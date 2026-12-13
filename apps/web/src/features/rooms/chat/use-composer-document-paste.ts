import { type ClipboardEvent, useLayoutEffect, useRef } from "react";

import { readDocumentClipboardLink } from "@/features/rooms/files/document-clipboard-link";
import { findTeamHubMessageTokenMatches } from "@/features/teamhub/teamhub-message-content";
import { translate } from "@/i18n/language";
import { composerMessages } from "./composer.messages";
import type { MessageComposerProps } from "./message-composer";
import {
  formatDocumentToken,
  type MessageDocumentOption,
  parseInternalDocumentLink,
} from "./message-composer-references";
import {
  type ComposerAttachments,
  filesFromClipboard,
} from "./use-composer-attachments";
import type { ComposerDraft } from "./use-composer-draft";
import type { ComposerPicker } from "./use-composer-picker";

export interface ComposerDocumentPasteInput {
  attachments: ComposerAttachments;
  disabled: boolean;
  documentOptionsReady?: boolean;
  draft: ComposerDraft;
  picker: ComposerPicker;
  resolveDocumentLink?: MessageComposerProps["resolveDocumentLink"];
}

/**
 * Pastes clipboard files as attachments and internal Document links as
 * structured Document tokens, resolving links the catalog cannot authorize.
 */
export function useComposerDocumentPaste({
  attachments: { addFiles },
  disabled,
  documentOptionsReady,
  draft,
  picker: { closePicker },
  resolveDocumentLink,
}: ComposerDocumentPasteInput) {
  // Link lookups can finish in any order. Each completion must validate the
  // draft against the catalog that includes the other pastes and picks.
  const latestDraft = useRef(draft);
  useLayoutEffect(() => {
    latestDraft.current = draft;
  });
  const {
    body,
    bodyRef,
    documentContexts,
    documentOptions,
    pendingCaretRef,
    resolvingDocumentLinksRef,
    selectedDocumentsRef,
    setMessageError,
    setResolvedDocumentOptions,
    setResolvingDocumentLinks,
    submitting,
    updateBody,
  } = draft;

  function pasteToken(
    document: MessageDocumentOption,
    options: MessageDocumentOption[],
  ) {
    // An earlier paste already owns its label, even if this ID sorts first.
    const token = formatDocumentToken(document, options);
    const taken = new Set(
      selectedDocumentsRef.current
        .filter((item) => item.documentId !== document.documentId)
        .map((item) => item.token),
    );
    if (!taken.has(token)) return token;
    const base = formatDocumentToken(document);
    let suffix = 2;
    while (taken.has(`${base}_${suffix}`)) suffix++;
    return `${base}_${suffix}`;
  }

  function pasteUnresolvedDocumentLink(
    event: ClipboardEvent<HTMLTextAreaElement>,
    link: NonNullable<ReturnType<typeof parseInternalDocumentLink>>,
    pasted: string,
    resolve: NonNullable<MessageComposerProps["resolveDocumentLink"]>,
  ) {
    event.preventDefault();
    const start = event.currentTarget.selectionStart ?? body.length;
    const end = event.currentTarget.selectionEnd ?? start;
    const bodyBeforePaste = body;
    const clipboardLink = readDocumentClipboardLink(
      event.clipboardData,
      window.location.origin,
    );
    const provisional: MessageDocumentOption = {
      documentId: link.documentId,
      name:
        clipboardLink?.title ??
        translate(composerMessages.documentFallbackName),
      tenantId: link.tenantId,
      updatedAt: "",
    };
    const provisionalOptions = [...documentOptions, provisional];
    const before = bodyBeforePaste.slice(0, start);
    const after = bodyBeforePaste.slice(end);
    const provisionalToken = pasteToken(provisional, provisionalOptions);
    const prefix = before && !/\s$/.test(before) ? " " : "";
    const suffix = !after || !/^\s/.test(after) ? " " : "";
    const tokenStart = before.length + prefix.length;
    const provisionalBody = `${before}${prefix}${provisionalToken}${suffix}${after}`;
    pendingCaretRef.current =
      tokenStart + provisionalToken.length + suffix.length;
    setResolvedDocumentOptions((current) => [
      ...current.filter(
        (option) => option.documentId !== provisional.documentId,
      ),
      provisional,
    ]);
    selectedDocumentsRef.current = [
      ...selectedDocumentsRef.current.filter(
        (item) => item.documentId !== provisional.documentId,
      ),
      { documentId: provisional.documentId, token: provisionalToken },
    ];
    updateBody(provisionalBody, documentContexts, provisionalOptions);
    closePicker();
    resolvingDocumentLinksRef.current += 1;
    setResolvingDocumentLinks(resolvingDocumentLinksRef.current);
    const stillSelected = () =>
      selectedDocumentsRef.current.some(
        (item) =>
          item.documentId === link.documentId &&
          item.token === provisionalToken,
      );
    void resolve(link)
      .then((resolved) => {
        if (
          resolved.documentId !== link.documentId ||
          (resolved.tenantId !== undefined &&
            resolved.tenantId !== link.tenantId)
        ) {
          throw new Error(translate(composerMessages.documentCannotBeShared));
        }
        setResolvedDocumentOptions((current) => [
          ...current.filter(
            (option) => option.documentId !== resolved.documentId,
          ),
          resolved,
        ]);
        if (!stillSelected()) return;
        const current = latestDraft.current;
        const options = [...current.documentOptions, resolved];
        const token = pasteToken(resolved, options);
        const nextBody = replacePendingDocumentToken(
          bodyRef.current,
          tokenStart,
          provisionalToken,
          token,
        );
        selectedDocumentsRef.current = [
          ...selectedDocumentsRef.current.filter(
            (item) => item.documentId !== resolved.documentId,
          ),
          { documentId: resolved.documentId, token },
        ];
        current.updateBody(nextBody, current.documentContexts, options);
      })
      .catch((error) => {
        setResolvedDocumentOptions((current) =>
          current.filter(
            (option) => option.documentId !== provisional.documentId,
          ),
        );
        if (!stillSelected()) return;
        const restoredBody = replacePendingDocumentToken(
          bodyRef.current,
          tokenStart,
          provisionalToken,
          pasted,
        );
        selectedDocumentsRef.current = selectedDocumentsRef.current.filter(
          (item) => item.documentId !== provisional.documentId,
        );
        latestDraft.current.updateBody(restoredBody);
        setMessageError(
          error instanceof Error
            ? error.message
            : translate(composerMessages.documentCannotBeShared),
        );
      })
      .finally(() => {
        resolvingDocumentLinksRef.current = Math.max(
          0,
          resolvingDocumentLinksRef.current - 1,
        );
        setResolvingDocumentLinks(resolvingDocumentLinksRef.current);
      });
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (disabled || submitting) return;
    const clipboardFiles = filesFromClipboard(event.clipboardData);
    if (clipboardFiles.length > 0) {
      if (addFiles(clipboardFiles)) event.preventDefault();
      return;
    }
    if (!documentOptionsReady) return;
    const pasted = event.clipboardData.getData("text/plain");
    const link = parseInternalDocumentLink(pasted, window.location.origin);
    if (!link) return;
    const document = documentOptions.find(
      (option) =>
        option.documentId === link.documentId &&
        (!option.tenantId || option.tenantId === link.tenantId),
    );
    if (!document || document.requiresRoomBinding) {
      if (!resolveDocumentLink) return;
      pasteUnresolvedDocumentLink(event, link, pasted, resolveDocumentLink);
      return;
    }

    event.preventDefault();
    const start = event.currentTarget.selectionStart ?? body.length;
    const end = event.currentTarget.selectionEnd ?? start;
    // An earlier lookup may have assigned a different suffix than catalog order.
    const token =
      selectedDocumentsRef.current.find(
        (item) => item.documentId === document.documentId,
      )?.token ?? pasteToken(document, documentOptions);
    const before = body.slice(0, start);
    const after = body.slice(end);
    const prefix = before && !/\s$/.test(before) ? " " : "";
    const suffix = !after || !/^\s/.test(after) ? " " : "";
    const nextBody = `${before}${prefix}${token}${suffix}${after}`;
    pendingCaretRef.current =
      before.length + prefix.length + token.length + suffix.length;
    selectedDocumentsRef.current = [
      ...selectedDocumentsRef.current.filter((item) => item.token !== token),
      {
        documentId: document.documentId,
        token,
      },
    ];
    updateBody(nextBody);
    closePicker();
  }

  return { handlePaste };
}

function replacePendingDocumentToken(
  body: string,
  expectedStart: number,
  pendingToken: string,
  replacement: string,
) {
  const matches = findTeamHubMessageTokenMatches(body, [pendingToken]);
  const match =
    matches.length === 1
      ? matches[0]
      : matches.find((item) => item.index === expectedStart);
  if (!match) return body;
  return `${body.slice(0, match.index)}${replacement}${body.slice(match.index + pendingToken.length)}`;
}
