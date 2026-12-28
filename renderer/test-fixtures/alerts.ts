// alerts.ts — what the page's alerts say, for a test about a read that failed.
//
// Imports nothing from Testing Library: its `screen` binds to `document` when
// it is first imported, and these tests install the DOM before that import.

/** Every `role="alert"` on the page, as text, joined — "" when there is none. */
export function alerts(): string {
  return [...document.querySelectorAll('[role="alert"]')].map((n) => n.textContent ?? "").join(" | ");
}
