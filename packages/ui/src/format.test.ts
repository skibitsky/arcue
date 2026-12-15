import { describe, expect, it } from "vitest";
import { formatChatTime } from "./format";

describe("formatChatTime", () => {
  const now = new Date(2026, 11, 15, 17, 41);
  const at = (month: number, day: number, hour = 9, minute = 5, year = 2026) =>
    new Date(year, month, day, hour, minute).getTime();

  it("shows the clock today, then yesterday, the weekday this week, and the date before", () => {
    expect(formatChatTime(at(11, 15, 0, 3), now)).toBe("00:03");
    expect(formatChatTime(at(11, 14, 23, 59), now)).toBe("Yesterday");
    expect(formatChatTime(at(11, 11), now)).toBe("Fri");
    expect(formatChatTime(at(11, 9), now)).toBe("Wed");
    expect(formatChatTime(at(11, 8), now)).toBe("Dec 8");
    expect(formatChatTime(at(0, 2, 9, 5, 2026), now)).toBe("Jan 2");
  });

  it("adds the year to a date from another year, and shows a clock for a time after now", () => {
    expect(formatChatTime(at(11, 9, 9, 5, 2025), now)).toBe("Dec 9, 2025");
    expect(formatChatTime(at(11, 16, 8, 0), now)).toBe("08:00");
  });
});
