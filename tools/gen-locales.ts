// Writes std/_i18n_data.synd: how std/i18n writes numbers, money, dates and plurals in every language it knows.
// The data is that of the engine Bun runs on (CLDR): bun tools/gen-locales.ts

// Languages first, then what differs from them in a region.
const parents: Record<string, string> = {
  "en-GB": "en", "en-AU": "en-GB", "en-NZ": "en-GB", "en-IE": "en-GB", "en-IN": "en-GB", "en-CA": "en", "pt-PT": "pt",
  "es-419": "es", "es-MX": "es-419", "de-AT": "de", "de-CH": "de", "fr-CA": "fr", "fr-CH": "fr", "nl-BE": "nl", "zh-Hant": "zh",
  "zh-HK": "zh-Hant", "sr-Latn": "sr", "ar-AE": "ar",
};
const languages = "ru uk be pl cs sk lt lv et fi en de fr es pt it nl sv da nb tr el he ar hi zh ja ko vi id hu ro bg sr hr sl".split(" ");
const tags = [...languages, ...Object.keys(parents)];

// CLDR rules: `/` is or, `&` is and, `!` is not equal; the letter is the category, what is left is `other`.
const slavic = "o:v=0&i%10=1&i%100!11;f:v=0&i%10=2-4&i%100!12-14";
const million = "m:i!0&i%1000000=0&v=0";
const whole = "o:i=1&v=0";
const single = "o:n=1";
const cardinals: Record<string, string> = {
  ru: `${slavic};m:v=0&i%10=0/v=0&i%10=5-9/v=0&i%100=11-14`,
  uk: `${slavic};m:v=0&i%10=0/v=0&i%10=5-9/v=0&i%100=11-14`,
  be: "o:n%10=1&n%100!11;f:n%10=2-4&n%100!12-14;m:n%10=0/n%10=5-9/n%100=11-14",
  pl: `${whole};f:v=0&i%10=2-4&i%100!12-14;m:v=0&i!1&i%10=0-1/v=0&i%10=5-9/v=0&i%100=12-14`,
  cs: `${whole};f:i=2-4&v=0;m:v!0`,
  sk: `${whole};f:i=2-4&v=0;m:v!0`,
  lt: "o:n%10=1&n%100!11-19;f:n%10=2-9&n%100!11-19;m:f!0",
  lv: "z:n%10=0/n%100=11-19/v=2&f%100=11-19;o:n%10=1&n%100!11/v=2&f%10=1&f%100!11/v!2&f%10=1",
  et: whole, fi: whole, en: whole, de: whole, nl: whole, sv: whole,
  fr: `o:i=0-1;${million}`,
  es: `${single};${million}`,
  pt: `o:i=0-1;${million}`,
  "pt-PT": `${whole};${million}`,
  it: `${whole};${million}`,
  da: "o:n=1/f!0&i=0-1",
  nb: single, tr: single, el: single, hu: single, bg: single,
  he: "o:i=1&v=0/i=0&v!0;t:i=2&v=0",
  ar: "z:n=0;o:n=1;t:n=2;f:n%100=3-10;m:n%100=11-99",
  hi: "o:i=0/n=1",
  ro: `${whole};f:v!0/n=0/n!1&n%100=1-19`,
  sr: "o:v=0&i%10=1&i%100!11/f%10=1&f%100!11;f:v=0&i%10=2-4&i%100!12-14/f%10=2-4&f%100!12-14",
  hr: "o:v=0&i%10=1&i%100!11/f%10=1&f%100!11;f:v=0&i%10=2-4&i%100!12-14/f%10=2-4&f%100!12-14",
  sl: "o:v=0&i%100=1;t:v=0&i%100=2;f:v=0&i%100=3-4/v!0",
};
const ordinals: Record<string, string> = {
  en: "o:n%10=1&n%100!11;t:n%10=2&n%100!12;f:n%10=3&n%100!13",
  uk: "f:n%10=3&n%100!13",
  be: "f:n%10=2-3&n%100!12-13",
  it: "m:n=8/n=11/n=80/n=800",
  fr: single, ro: single, vi: single,
  sv: "o:n%10=1-2&n%100!11-12",
  hu: "o:n=1/n=5",
  hi: "o:n=1;t:n=2-3;f:n=4;m:n=6",
};

const currencies = (
  "AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC CUP CVE CZK " +
  "DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF " +
  "KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK " +
  "PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX " +
  "USD UYU UZS VES VND VUV WST XAF XCD XOF XPF YER ZAR ZMW"
).split(" ");

type Parts = { type: string; value: string }[];
const styles = ["short", "medium", "long", "full"] as const;
type Style = (typeof styles)[number];

const moment = (month: number, day: number, hour = 9, minute = 4, second = 7): Date => new Date(Date.UTC(2026, month - 1, day, hour, minute, second));
const dateParts = (tag: string, options: Intl.DateTimeFormatOptions, date: Date): Parts =>
  new Intl.DateTimeFormat(tag, { timeZone: "UTC", numberingSystem: "latn", ...options }).formatToParts(date);
const partOf = (parts: Parts, type: string): string => parts.find((part) => part.type === type)?.value ?? "";
const months = Array.from({ length: 12 }, (_, at) => at + 1);
// 2026-03-02 is a Monday.
const weekdays = Array.from({ length: 7 }, (_, at) => moment(3, 2 + at));

function checked(text: string): string {
  if (/[|;%#¤]/.test(text)) throw new Error(`a separator in the data: ${text}`);
  return text;
}

const monthNames = (tag: string, month: "long" | "short"): string[] => months.map((at) => new Intl.DateTimeFormat(tag, { timeZone: "UTC", month }).format(moment(at, 5)));
const monthsOf = (tag: string, options: Intl.DateTimeFormatOptions): string[] => months.map((month) => partOf(dateParts(tag, options, moment(month, 5)), "month"));
const weekdaysOf = (tag: string, options: Intl.DateTimeFormatOptions): string[] => weekdays.map((day) => partOf(dateParts(tag, options, day), "weekday"));

// The pattern of a date: `%d` and `%m` have two digits, `%e` and `%n` as many as needed, `%b` and `%B` are names.
function datePattern(tag: string, style: Style): string {
  const name = style === "medium" ? "%b" : "%B";
  return dateParts(tag, { dateStyle: style }, moment(3, 5)).map(({ type, value }) => {
    if (type === "day") return value === "05" ? "%d" : "%e";
    if (type === "month") return value === "03" ? "%m" : value === "3" ? "%n" : name;
    if (type === "year") return value === "26" ? "%y" : "%Y";
    if (type === "weekday") return "%A";
    return checked(value);
  }).join("");
}

function timePattern(tag: string, style: "short" | "medium"): string {
  const isHalf = dateParts(tag, { timeStyle: style }, moment(3, 5, 15)).some((part) => part.type === "hour" && Number(part.value) === 3);
  return dateParts(tag, { timeStyle: style }, moment(3, 5)).map(({ type, value }) => {
    if (type === "hour") return `%${value === "09" ? (isHalf ? "I" : "H") : isHalf ? "l" : "k"}`;
    if (type === "minute") return "%M";
    if (type === "second") return "%S";
    if (type === "dayPeriod") return "%p";
    return checked(value);
  }).join("");
}

const textOf = (parts: Parts): string => parts.map((part) => part.value).join("");

// How a date and a time stand together: `%1, %0`; the last one is not repeated.
function gluePatterns(tag: string): string {
  const day = moment(3, 5);
  const time = textOf(dateParts(tag, { timeStyle: "short" }, day));
  const found = styles.map((style) => {
    const both = textOf(dateParts(tag, { dateStyle: style, timeStyle: "short" }, day));
    const pattern = both.replace(textOf(dateParts(tag, { dateStyle: style }, day)), "%1").replace(time, "%0");
    if (!pattern.includes("%1") || !pattern.includes("%0")) throw new Error(`${tag}: no date or no time in ${both}`);
    checked(pattern.replace("%1", "").replace("%0", ""));
    return pattern;
  });
  while (found.length > 1 && found.at(-1) === found.at(-2)) found.pop();
  return found.join(";");
}

// Two names, or one for every hour in a language that has more parts of the day than two.
function halves(tag: string): string {
  const all = Array.from({ length: 24 }, (_, hour) => partOf(dateParts(tag, { timeStyle: "short" }, moment(3, 5, hour)), "dayPeriod"));
  const isPlain = all.every((name, hour) => name === all[hour < 12 ? 0 : 12]);
  return (isPlain ? [all[0], all[12]] : all).join(";");
}

// The mark of direction before a minus belongs to the minus.
function numberParts(tag: string, options: Intl.NumberFormatOptions, value: number): Parts {
  const parts: Parts = [];
  for (const { type, value: text } of new Intl.NumberFormat(tag, options).formatToParts(value)) {
    const last = parts.at(-1);
    const mark = type === "minusSign" && last?.type === "literal" ? (/[\u200e\u061c]$/.exec(last.value)?.[0] ?? "") : "";
    if (last && mark) last.value = last.value.slice(0, -1);
    if (last?.value === "") parts.pop();
    parts.push({ type, value: mark + text });
  }
  return parts;
}

// `#` is the number, `¤` the sign of the currency, `-` the minus of the language.
function numberPattern(parts: Parts): string {
  const digits = new Set(["integer", "group", "decimal", "fraction"]);
  let text = "";
  for (const { type, value } of parts) {
    if (digits.has(type)) text += text.endsWith("#") ? "" : "#";
    else if (type === "currency") text += "¤";
    else if (type === "minusSign") text += "-";
    else text += value;
  }
  return text;
}

function percentPattern(tag: string): string {
  const [plain, minus] = [0.5, -0.5].map((value) => numberPattern(numberParts(tag, { style: "percent" }, value)));
  if (minus !== `-${plain}`) throw new Error(`${tag}: percents below zero are written ${minus}`);
  return plain ?? "";
}

function numberFields(tag: string): string[] {
  const parts = numberParts(tag, {}, -1234567.5);
  const groups = parts.filter((part) => part.type === "integer").map((part) => part.value);
  const isShort = partOf(numberParts(tag, {}, 1234), "group") !== "";
  const money = (value: number): Parts => numberParts(tag, { style: "currency", currency: "EUR" }, value);
  return [
    partOf(parts, "decimal"),
    partOf(parts, "group"),
    `${isShort ? 1 : 2}${groups[1]?.length === 2 ? "i" : ""}`,
    partOf(parts, "minusSign"),
    partOf(numberParts(tag, {}, 0), "integer"),
    percentPattern(tag),
    moneyPattern(tag, 1),
    moneyPattern(tag, -1),
    partOf(money(1234567.5), "decimal"),
    partOf(money(1234567.5), "group"),
  ];
}

// A code of letters would show a space that is not in the pattern itself, `$` does not.
const moneyPattern = (tag: string, value: number): string =>
  numberPattern(numberParts(tag, { style: "currency", currency: "USD", currencyDisplay: "narrowSymbol" }, value));

// The marks of direction around a sign belong to it, so it is what stands in the place of `¤`.
function symbolOf(tag: string, currency: string): string {
  const one = partOf(numberParts(tag, {}, 1), "integer");
  const [before = "", after = ""] = moneyPattern(tag, 1).replace("#", one).split("¤");
  const text = new Intl.NumberFormat(tag, { style: "currency", currency, maximumFractionDigits: 0 }).format(1);
  const sign = text.slice(before.length, text.length - after.length);
  return after === "" ? sign.replace(/^\u00a0/, "") : sign.replace(/\u00a0$/, "");
}

// What most languages write.
const commonSymbols = new Map(currencies.map((currency) => {
  const counts = new Map<string, number>();
  for (const tag of languages) counts.set(symbolOf(tag, currency), (counts.get(symbolOf(tag, currency)) ?? 0) + 1);
  return [currency, [...counts].reduce((best, next) => (next[1] > best[1] ? next : best))[0]];
}));

const symbolPairs = (isListed: (currency: string) => boolean, of: (currency: string) => string): string =>
  currencies.filter(isListed).map((currency) => `${currency}=${checked(of(currency))}`).join(";");

function symbolsOf(tag: string): string {
  const parent = parents[tag];
  const known = (currency: string): string => (parent ? symbolOf(parent, currency) : commonSymbols.get(currency)) ?? currency;
  return symbolPairs((currency) => symbolOf(tag, currency) !== known(currency), (currency) => symbolOf(tag, currency));
}

const listed = (names: string[], like?: string[]): string => (like && names.join() === like.join() ? "=" : names.map(checked).join(";"));

function dateFields(tag: string): string[] {
  const long = monthsOf(tag, { dateStyle: "long" });
  const medium = monthsOf(tag, { dateStyle: "medium" });
  const hasNames = medium.every((name) => !/^\d+$/.test(name));
  const alone = monthNames(tag, "short");
  const days = weekdaysOf(tag, { dateStyle: "full" });
  return [
    ...styles.map((style) => datePattern(tag, style)),
    timePattern(tag, "short"),
    timePattern(tag, "medium"),
    gluePatterns(tag),
    halves(tag),
    listed(long),
    listed(hasNames ? medium : alone, long),
    listed(monthNames(tag, "long"), long),
    listed(alone, hasNames ? medium : alone),
    listed(days),
    listed(weekdaysOf(tag, { weekday: "long" }), days),
    listed(weekdaysOf(tag, { weekday: "short" }), days),
  ];
}

// In a region an empty field is that of the parent.
function row(tag: string): string {
  const fieldsOf = (of: string): string[] => [cardinals[of] ?? "", ordinals[of] ?? "", ...numberFields(of), ...dateFields(of)];
  const parent = parents[tag];
  const own = fieldsOf(tag);
  const inherited = parent ? fieldsOf(parent) : [];
  const fields = own.map((field, at) => (field === inherited[at] ? "" : field));
  own.forEach((field, at) => {
    if (parent && field === "" && inherited[at] !== "" && at > 1) throw new Error(`${tag}: field ${at} cannot be emptied`);
  });
  return [tag, parent ?? "", symbolsOf(tag), ...fields].join("|");
}

// ISO 8601 and the names of the root of CLDR for a language that has no row.
const root = [
  "root", "", symbolPairs((currency) => commonSymbols.get(currency) !== currency, (currency) => commonSymbols.get(currency) ?? currency),
  "", "", ".", ",", "1", "-", "0", "#%", "¤#", "-¤#", ".", ",",
  "%Y-%m-%d", "%Y-%m-%d", "%Y-%m-%d", "%Y-%m-%d", "%H:%M", "%H:%M:%S", "%1 %0", ";",
  months.map((month) => `M${String(month).padStart(2, "0")}`).join(";"), "=", "=", "=", "Mon;Tue;Wed;Thu;Fri;Sat;Sun", "=", "=",
].join("|");

const invisible = /[\u007f-\u00a0\u00ad\u061c\u2000-\u200f\u2028-\u202f\u2060-\u206f]/g;
const literal = (text: string): string => text.replace(/["\\{}]/g, (sign) => (/[{}]/.test(sign) ? sign + sign : `\\${sign}`)).replace(invisible, (sign) => `\\u{${sign.charCodeAt(0).toString(16)}}`);

const lines = [
  "// Made by tools/gen-locales.ts from CLDR, do not edit. One line for a language or a region; std/i18n names the fields.",
  "",
  `_I18N_ROWS:const """${[root, ...tags.map(row)].map(literal).join("\n")}"""`,
  "",
];
await Bun.write(new URL("../std/_i18n_data.synd", import.meta.url), lines.join("\n"));
