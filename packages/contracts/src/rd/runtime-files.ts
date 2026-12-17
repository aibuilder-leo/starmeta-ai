import { z } from 'zod';

export const RUNTIME_FILE_READ_MAX_BYTES = 2 * 1024 * 1024;
export const RUNTIME_FILE_WRITE_MAX_BYTES = 512 * 1024;
export const RUNTIME_FILE_EDIT_PART_MAX_BYTES = 64 * 1024;

const utf8 = new TextEncoder();
const editText = z.string().max(RUNTIME_FILE_EDIT_PART_MAX_BYTES);
const isText = (value: string): boolean => !value.includes('\0') && utf8.encode(value).length <= RUNTIME_FILE_EDIT_PART_MAX_BYTES;

export const RuntimeFileEdit = z.object({
  oldText: editText.min(1).refine(isText),
  newText: editText.refine(isText),
  replaceAll: z.boolean().optional(),
}).strict();
export type RuntimeFileEdit = z.infer<typeof RuntimeFileEdit>;

export const RuntimeEditFileInput = z.object({
  path: z.string().min(1),
  edits: z.array(RuntimeFileEdit).min(1).max(20),
  expectedSha256: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
}).strict();

export const RuntimeEditFileResult = z.object({
  path: z.string().min(1),
  sha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  replacements: z.number().int().positive(),
  firstChangedLine: z.number().int().positive(),
}).strict();
export type RuntimeEditFileResult = z.infer<typeof RuntimeEditFileResult>;

export const runtimeSearchRegexGuide = 'Sandbox regex supports a portable ERE subset. Use [ ]+ for one or more spaces and [0-9] for a digit. '
  + 'Shorthands such as \\s, \\d and \\b, POSIX named classes and lookaround are unsupported.';

export const RuntimeSearchOptions = z.object({
  regex: z.boolean().optional().describe(runtimeSearchRegexGuide),
  glob: z.string().min(1).max(200).optional(),
  ignoreCase: z.boolean().optional(),
  maxResults: z.number().int().min(1).max(200).optional(),
}).strict();
export type RuntimeSearchOptions = z.infer<typeof RuntimeSearchOptions>;

export const RuntimeSearchTextInput = RuntimeSearchOptions.extend({
  query: z.string().min(1).max(300).refine((query) => !query.includes('\0') && !/[\r\n]/u.test(query)),
  path: z.string().min(1).optional(),
}).refine((input) => !input.regex || input.query.length <= 200);
