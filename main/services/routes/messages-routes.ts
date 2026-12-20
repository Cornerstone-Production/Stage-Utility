// MessageRefused is 400, MessagingConflict is 409, and groups-not-cleared is 500.
// Leave other failures to the dispatcher so a failed send never reads as a refusal.
// Path ids are shape-checked before lookup.

import { MESSAGE_ID } from "../../types/messages.js";
import { MessageRefused } from "../message-rules.js";
import { GroupsNotCleared, messagesService } from "../messages-service.js";
import { MessagingConflict } from "../messaging-store.js";
import { type RouteCtx, error, json, readBodyOrEmpty, readBodyTolerant } from "./context.js";
import type http from "node:http";
import { isRecord } from "../../types/is-record.js";

function objectBody(body: unknown): Record<string, unknown> | null {
  return isRecord(body) ? body : null;
}

/** Answer a failure the caller can act on, or rethrow one they cannot. */
function answerFailure(res: http.ServerResponse, err: unknown): void {
  if (err instanceof MessagingConflict) {
    console.warn("[messages] refused a save of the groups and quick messages built from an older version of the config");
    error(res, err.message, 409, "config-changed");
  } else if (err instanceof GroupsNotCleared) {
    // Saved, but the screens still hold a group that is gone. 500 with the message
    // and a code, so the page can tell it from a save that did not happen: the
    // config it holds is out of date either way.
    error(res, err.message, 500, "groups-not-cleared");
  } else if (err instanceof MessageRefused) {
    error(res, err.message);
  } else {
    throw err;
  }
}

export async function messagesRoutes(c: RouteCtx): Promise<void> {
  const { req, res, pathname, method } = c;

  if (method === "GET" && pathname === "/api/messages") {
    json(res, messagesService.state());
    return;
  }

  if (method === "POST" && pathname === "/api/messages") {
    const body = objectBody(await readBodyTolerant(req));
    if (!body) {
      error(res, "body must be { to, text, alert?, from? }");
      return;
    }
    try {
      const message = await messagesService.send({ to: body.to, text: body.text, alert: body.alert, from: body.from });
      json(res, message, 201);
    } catch (err) {
      answerFailure(res, err);
    }
    return;
  }

  const clearMatch = pathname.match(/^\/api\/messages\/([^/]+)\/clear-alert$/);
  if (method === "POST" && clearMatch) {
    const id = clearMatch[1];
    if (!MESSAGE_ID.test(id)) {
      error(res, "that is not a message id");
      return;
    }
    const body = await readBodyOrEmpty(req);
    try {
      if ((await messagesService.clearAlert(id, body.from)) === "not-found") {
        error(res, "no message has that id", 404);
      } else {
        json(res, messagesService.state());
      }
    } catch (err) {
      answerFailure(res, err);
    }
    return;
  }

  const replyMatch = pathname.match(/^\/api\/messages\/([^/]+)\/replies$/);
  if (method === "POST" && replyMatch) {
    const id = replyMatch[1];
    if (!MESSAGE_ID.test(id)) {
      error(res, "that is not a message id");
      return;
    }
    const body = objectBody(await readBodyTolerant(req));
    if (!body) {
      error(res, "body must be { text, objectId, outputId? }");
      return;
    }
    try {
      const result = await messagesService.reply(id, { text: body.text, objectId: body.objectId, outputId: body.outputId });
      if (result.ok) json(res, result.reply, 201);
      else error(res, result.reason, result.status);
    } catch (err) {
      answerFailure(res, err);
    }
    return;
  }

  if (method === "GET" && pathname === "/api/messaging") {
    json(res, await messagesService.config());
    return;
  }

  if (method === "PUT" && pathname === "/api/messaging") {
    try {
      json(res, await messagesService.updateConfig(await readBodyTolerant(req)));
    } catch (err) {
      answerFailure(res, err);
    }
    return;
  }
}
