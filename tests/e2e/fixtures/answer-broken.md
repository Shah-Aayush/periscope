I found **3 problems** on this page.

1. **The ticket list fails to load.** `GET /api/tickets?page=2` returns **500** with `{"error": "database timeout"}`, and the page logs `Failed to load tickets: HTTP 500`.
   Fix: look at the query behind page 2, and show a retry button instead of an empty list.
2. **Broken image with no alt text.** `/missing-logo.png` returns 404 and the `<img>` has no `alt`.
   Fix: point it at the right asset and add `alt="Acme logo"`.
3. **Text overflows its box.** The maintenance banner is 220px wide but its text needs more room.

```css
.banner { white-space: normal; }
```
