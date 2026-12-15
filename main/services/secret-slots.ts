// secret-slots.ts — the fixed names of secrets.bin slots that are not an integration id.
//
// A module with no imports, because secrets.ts names these slots in its log lines and
// the stores that write them import secrets.ts: defined in a store, they would be read
// by secrets.ts before that store had run whenever the store loaded first.

/** Cloudflare account id, API token and origin for deploying the public page. */
export const DEPLOY_SECRET_SLOT = "servicecue-deploy";

/** The token that authenticates a push to the public page, under `token`, and the origin it is for, under `origin`. */
export const PUBLISH_SECRET_SLOT = "servicecue-publish";
