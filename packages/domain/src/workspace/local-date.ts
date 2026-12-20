import { Schema } from "effect";

const isLeapYear = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

const daysInMonth = (year: number, month: number) => {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
};

/**
 * A calendar date with no time or time zone, written `YYYY-MM-DD`. Its text order is its
 * calendar order, so two local dates compare with `<` and `>`.
 */
export const LocalDate = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/),
  Schema.makeFilter((text) => {
    const year = Number(text.slice(0, 4));
    const month = Number(text.slice(5, 7));
    const day = Number(text.slice(8, 10));
    const exists = month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
    return exists || `${text} is not a calendar date`;
  }),
).pipe(Schema.brand("LocalDate"));
export type LocalDate = typeof LocalDate.Type;
