type Fraction = { numerator: bigint; denominator: bigint };

function exactText({ numerator, denominator }: Fraction): string {
  if (!denominator) return "Division by zero is undefined.";
  const sign = (numerator < 0n) !== (denominator < 0n) && numerator !== 0n ? "-" : "";
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  let a = n, b = d;
  while (b) [a, b] = [b, a % b];
  let factors = d / a;
  for (const prime of [2n, 5n]) while (factors % prime === 0n) factors /= prime;
  if (factors !== 1n) return sign + String(n / a) + "/" + String(d / a);

  let remainder = n % d;
  let result = sign + String(n / d);
  if (remainder) result += ".";
  while (remainder) {
    result += String(remainder * 10n / d);
    remainder = remainder * 10n % d;
  }
  return result;
}

function combine(left: Fraction, op: string, right: Fraction): Fraction {
  const { numerator: a, denominator: b } = left;
  const { numerator: c, denominator: d } = right;
  // An undefined subexpression stays undefined even when inverted or multiplied by zero.
  if (!b || !d) return { numerator: 0n, denominator: 0n };
  if (op === "*") return { numerator: a * c, denominator: b * d };
  if (op === "/") return { numerator: a * d, denominator: b * c };
  return { numerator: a * d + (op === "+" ? 1n : -1n) * b * c, denominator: b * d };
}

export function arithmeticCorrection(instruction: string): "*" | "/" | undefined {
  if (instruction.length > 100) return;
  const match = /^(?:no[,.]? )?i meant (?:the (?:whole(?: thing)?|result) )?(multiplied|mulplied|multiply|divided|divide)(?: the (?:whole(?: thing)?|result))?[.!?]*$/i
    .exec(instruction.trim().replace(/\s+/g, " "));
  if (match) return /^d/i.test(match[1]!) ? "/" : "*";
}

// Accept a complete arithmetic question only. Limits bound the parse tree and all BigInts.
export function exactArithmeticAnswer(instruction: string, correction?: "*" | "/"): string | undefined {
  if (instruction.length > 256) return;
  const input = instruction.trim().toLowerCase().replace(/\s+/g, " ")
    .replace(/ (?:reply with the number only|return only the number|just the number(?:,? please)?)[.!]?$/, "")
    .replace(/[.?!]$/, "").trim();
  const body = input.replace(/^(?:please )?(?:calculate|what is|what['’]?s|compute|evaluate) /, "");
  if (/^\d{1,4}[-/]\d{1,2}[-/]\d{1,4}$/.test(body)) return;
  const parts = body.replace(/^(?:multiply|divide) ([+-]?\d+(?:\.\d+)?) by /,
    (_, value: string) => value + (body.startsWith("multiply") ? "*" : "/"))
    .replaceAll("−", "-").replaceAll("×", "*").replaceAll("÷", "/")
    .replace(/\b(?:multiply|multiplied) by\b|\b(?:times|into)\b|(?<=[\d)]\s*)x(?=\s*[\d(])/g, "*")
    .replace(/\bdivided? by\b/g, "/").replace(/\bplus\b/g, "+").replace(/\bminus\b/g, "-")
    .replace(/\b(multiply|divide) (?:the )?(?:whole(?: thing)?|result) by /g,
      (_, op: string) => op === "multiply" ? "the whole * " : "the whole / ")
    .split(/,? (?:and )?(?:then )?(?:the )?(?:whole(?: thing)?|result) /);
  let formula = parts[0]!;
  for (const step of parts.slice(1)) {
    if (!/^[*/+-]/.test(step)) return;
    formula = "(" + formula + ")" + step;
  }
  const tokens = formula.match(/\d+(?:\.\d+)?|\S/g) ?? [];
  if (!tokens.length || tokens.length > 64) return;
  if (correction) {
    // A correction can only change the final factor of the preceding user expression.
    const last = tokens.length - 2;
    if (!/^[*/]$/.test(tokens[last] ?? "") || !/^\d/.test(tokens[last + 1] ?? "")) return;
    tokens[last] = correction;
  }
  let cursor = 0, operations = 0;
  function atom(): Fraction | undefined {
    const sign = tokens[cursor] === "-" ? -1n : 1n;
    if (tokens[cursor] === "-" || tokens[cursor] === "+") cursor++;
    const token = tokens[cursor++];
    if (token === "(") {
      const value = expression();
      if (!value || tokens[cursor++] !== ")") return;
      return { ...value, numerator: sign * value.numerator };
    }
    if (!token || !/^\d{1,18}(?:\.\d{1,12})?$/.test(token)) return;
    return { numerator: sign * BigInt(token.replace(".", "")), denominator: 10n ** BigInt(token.split(".")[1]?.length ?? 0) };
  }
  function expression(minimum = 1): Fraction | undefined {
    let left = atom();
    while (left) {
      const op = tokens[cursor] ?? "";
      const priority = op === "*" || op === "/" ? 2 : op === "+" || op === "-" ? 1 : 0;
      if (priority < minimum) break;
      cursor++;
      operations++;
      const right = expression(priority + 1);
      if (!right) return;
      left = combine(left, op, right);
    }
    return left;
  }
  const result = expression();
  if (result && operations && cursor === tokens.length) return exactText(result);
}
