// Free text that reaches a tool response obeys one rule: a single line free of control and
// invisible characters. An input boundary refuses text that breaks it (singleLineProblem); text
// stored before a boundary tightened is neutralized where it is rendered (neutralizeForResponse),
// each such character shown as a visible [U+XXXX] label and never silently dropped.
//
// Every range is a pair of numbers and the character classes are assembled at load time, so this
// source file never carries a raw invisible character.

type CodePointRange = readonly [number, number];

const C0_CONTROLS: CodePointRange = [0x0000, 0x001f];
const C0_CONTROLS_BEFORE_LINE_FEED: CodePointRange = [0x0000, 0x0009];
const C0_CONTROLS_AFTER_LINE_FEED: CodePointRange = [0x000b, 0x001f];
const DELETE_AND_C1_CONTROLS: CodePointRange = [0x007f, 0x009f];
const SOFT_HYPHEN: CodePointRange = [0x00ad, 0x00ad];
const ARABIC_LETTER_MARK: CodePointRange = [0x061c, 0x061c];
const MONGOLIAN_VOWEL_SEPARATOR: CodePointRange = [0x180e, 0x180e];
const ZERO_WIDTH_CHARACTERS_AND_DIRECTIONAL_MARKS: CodePointRange = [0x200b, 0x200f];
const LINE_SEPARATORS_AND_BIDI_EMBEDDING_CONTROLS: CodePointRange = [0x2028, 0x202e];
const WORD_JOINER_AND_INVISIBLE_OPERATORS: CodePointRange = [0x2060, 0x2064];
const BIDI_ISOLATES: CodePointRange = [0x2066, 0x2069];
const ZERO_WIDTH_NO_BREAK_SPACE: CodePointRange = [0xfeff, 0xfeff];
const INTERLINEAR_ANNOTATION_CONTROLS: CodePointRange = [0xfff9, 0xfffb];
const TAG_CHARACTERS: CodePointRange = [0xe0000, 0xe007f];

const INVISIBLE_BEYOND_C0_RANGES: readonly CodePointRange[] = [
  DELETE_AND_C1_CONTROLS,
  SOFT_HYPHEN,
  ARABIC_LETTER_MARK,
  MONGOLIAN_VOWEL_SEPARATOR,
  ZERO_WIDTH_CHARACTERS_AND_DIRECTIONAL_MARKS,
  LINE_SEPARATORS_AND_BIDI_EMBEDDING_CONTROLS,
  WORD_JOINER_AND_INVISIBLE_OPERATORS,
  BIDI_ISOLATES,
  ZERO_WIDTH_NO_BREAK_SPACE,
  INTERLINEAR_ANNOTATION_CONTROLS,
  TAG_CHARACTERS,
];

const CONTROL_OR_INVISIBLE_RANGES: readonly CodePointRange[] = [C0_CONTROLS, ...INVISIBLE_BEYOND_C0_RANGES];
const CONTROL_OR_INVISIBLE_BESIDES_LINE_FEED_RANGES: readonly CodePointRange[] = [
  C0_CONTROLS_BEFORE_LINE_FEED,
  C0_CONTROLS_AFTER_LINE_FEED,
  ...INVISIBLE_BEYOND_C0_RANGES,
];

const CONTROL_OR_INVISIBLE_REGEX = characterClassRegex(CONTROL_OR_INVISIBLE_RANGES, "u");
const CONTROL_OR_INVISIBLE_BESIDES_LINE_FEED_REGEX = characterClassRegex(
  CONTROL_OR_INVISIBLE_BESIDES_LINE_FEED_RANGES,
  "u",
);
// The global twin serves replace alone: replace resets lastIndex on its own, so the flag carries no
// state from one call to the next, while test keeps to the non-global regexes above.
const EVERY_CONTROL_OR_INVISIBLE_REGEX = characterClassRegex(CONTROL_OR_INVISIBLE_RANGES, "gu");

const HEXADECIMAL_RADIX = 16;
const LABEL_MINIMUM_DIGITS = 4;

function characterClassRegex(ranges: readonly CodePointRange[], flags: string): RegExp {
  const characterClass = ranges
    .map(([first, last]) => `${String.fromCodePoint(first)}-${String.fromCodePoint(last)}`)
    .join("");
  return new RegExp(`[${characterClass}]`, flags);
}

export function containsControlOrInvisibleCharacter(text: string): boolean {
  return CONTROL_OR_INVISIBLE_REGEX.test(text);
}

// The multi-line phase description is the one text allowed to carry a line feed.
export function containsControlOrInvisibleCharacterBesidesLineFeed(text: string): boolean {
  return CONTROL_OR_INVISIBLE_BESIDES_LINE_FEED_REGEX.test(text);
}

// Returns the refusal text for a free-text field, or null when the text is a clean single line;
// every caller throws it with its own error class.
export function singleLineProblem(subject: string, text: string): string | null {
  if (text.trim() === "") {
    return `${subject} must not be blank`;
  }
  if (containsControlOrInvisibleCharacter(text)) {
    return `${subject} must be a single line free of control and invisible characters`;
  }
  return null;
}

export function neutralizeForResponse(text: string): string {
  return text.replace(EVERY_CONTROL_OR_INVISIBLE_REGEX, codePointLabel);
}

function codePointLabel(character: string): string {
  const digits = character.codePointAt(0)!.toString(HEXADECIMAL_RADIX).toUpperCase();
  return `[U+${digits.padStart(LABEL_MINIMUM_DIGITS, "0")}]`;
}
