/** Common syntax for GNU grep ERE and the Unicode RegExp sandbox helpers. */
const METACHARACTERS = '.^$\\*+?()[]{}|';
const asciiLetter = /^[A-Za-z]$/u;
const ranges = ['0123456789', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'];

function unsupported(): never {
  throw new Error('search_regex_unsupported');
}

function oppositeAsciiCase(character: string): string {
  return character <= 'Z' ? character.toLowerCase() : character.toUpperCase();
}

function characterClass(body: string, ignoreCase: boolean): string {
  const negated = body.startsWith('^');
  const characters = negated ? body.slice(1) : body;
  if (!characters) unsupported();
  let result = '';
  for (let index = 0; index < characters.length; index++) {
    const character = characters[index]!;
    if (characters[index + 1] === '-') {
      const end = characters[index + 2];
      if (!end || character > end || !ranges.some((range) => range.includes(character) && range.includes(end))) unsupported();
      result += character + '-' + end;
      if (ignoreCase && asciiLetter.test(character)) result += oppositeAsciiCase(character) + '-' + oppositeAsciiCase(end);
      index += 2;
    } else {
      if (character < ' ' || character > '~' || '\\[]^-'.includes(character)) unsupported();
      result += character;
      if (ignoreCase && asciiLetter.test(character)) result += oppositeAsciiCase(character);
    }
  }
  return '[' + (negated ? '^' : '') + result + ']';
}

export function portableSearchRegex(query: string, ignoreCase = false): string {
  if (!query || query.length > 200 || query.includes('\0') || /[\r\n]/u.test(query)) unsupported();
  let result = '';
  let groups = 0;
  let hasOperand = false;
  let repeatable = false;
  for (let index = 0; index < query.length; ) {
    const character = String.fromCodePoint(query.codePointAt(index)!);
    index += character.length;
    if (character === '[') {
      const end = query.indexOf(']', index);
      if (end < 0) unsupported();
      result += characterClass(query.slice(index, end), ignoreCase);
      index = end + 1;
    } else if (character === '\\') {
      const following = query[index++];
      if (!following || !METACHARACTERS.includes(following)) unsupported();
      result += '\\' + following;
    } else if (character === '(' || character === '|') {
      if (character === '(') groups++;
      else if (!hasOperand) unsupported();
      result += character;
      repeatable = hasOperand = false;
      continue;
    } else if (character === ')') {
      if (groups === 0 || !hasOperand) unsupported();
      groups--;
      result += character;
    } else if (character === '^' || character === '$') {
      result += character;
      hasOperand = true;
      repeatable = false;
      continue;
    } else if ('*+?{'.includes(character)) {
      if (!repeatable) unsupported();
      if (character !== '{') result += character;
      else {
        const repeat = /^(\d{1,3})(,(\d{0,3}))?\}/u.exec(query.slice(index));
        if (!repeat || (repeat[3] && Number(repeat[1]) > Number(repeat[3]))) unsupported();
        result += '{' + Number(repeat[1]) + (repeat[2] ? ',' + (repeat[3] ? Number(repeat[3]) : '') : '') + '}';
        index += repeat[0].length;
      }
      repeatable = false;
      continue;
    } else {
      if (character === ']' || character === '}' || (character.length === 1 && character >= '\uD800' && character <= '\uDFFF')) unsupported();
      result += ignoreCase && asciiLetter.test(character) ? '[' + character + oppositeAsciiCase(character) + ']' : character;
    }
    repeatable = hasOperand = true;
  }
  if (groups !== 0 || !hasOperand) unsupported();
  return result;
}
