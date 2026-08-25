// Every R2 key goes through here.
//
// PR previews share the STAGING bucket rather than getting their own, and are kept
// apart by a `pr-<N>/` key prefix that pr-close-cleanup.yml deletes wholesale. That
// only holds if the prefix is applied in one place — a single call site that reaches
// for `env.MEDIA` directly can write outside its preview and clobber staging.
export const scopedKey = (env: { KEY_PREFIX?: string }, key: string) =>
  env.KEY_PREFIX ? `${env.KEY_PREFIX}${key}` : key;

export const putObject = (
  env: { MEDIA: R2Bucket; KEY_PREFIX?: string },
  key: string,
  value: ReadableStream | ArrayBuffer | string,
) => env.MEDIA.put(scopedKey(env, key), value);

export const getObject = (env: { MEDIA: R2Bucket; KEY_PREFIX?: string }, key: string) =>
  env.MEDIA.get(scopedKey(env, key));

export const deleteObject = (env: { MEDIA: R2Bucket; KEY_PREFIX?: string }, key: string) =>
  env.MEDIA.delete(scopedKey(env, key));
