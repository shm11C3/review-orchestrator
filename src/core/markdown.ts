/**
 * A policy name or a login as inline code. It cannot break out of the code span, and it never
 * leaves a raw `@name` in the body: bots read raw comments and could act on a mention.
 */
export const code = (s: string): string => `\`${s.replace(/`/g, "'").replace(/@/g, "@\u200b")}\``;
