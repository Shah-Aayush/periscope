/**
 * errors.js — intentional error triggers for Bob DevTools testing
 */

// ── Auto-fire on load ─────────────────────────────────────────
// Fires a mix of warnings and errors as soon as the page loads
// so the Errors tab has something to show immediately.

window.addEventListener("DOMContentLoaded", () => {
  console.warn("DeprecationWarning: <img> missing alt attribute on line 78. This will be an error in the next version.");
  console.warn("Performance: Layout thrash detected — avoid reading offsetWidth inside a loop.");
  console.error("Uncaught TypeError: Cannot read properties of null (reading 'addEventListener') — check that #subscribe-btn exists before attaching handlers.");
});

// ── Form submit error ─────────────────────────────────────────
function handleSubmit(e) {
  e.preventDefault();
  const score = document.getElementById("score").value;
  // Intentional: calling .toFixed() on a string
  console.error(`ValidationError: score.toFixed is not a function — received string "${score}", expected number.`);
  const result = score.toFixed(2); // throws TypeError
  console.log("Score:", result);
  return false;
}

// ── Individual trigger functions ──────────────────────────────

function throwTypeError() {
  try {
    const obj = null;
    obj.doSomething(); // TypeError: Cannot read properties of null
  } catch (e) {
    console.error(`TypeError: ${e.message}\n    at throwTypeError (errors.js:31)\n    at HTMLButtonElement.onclick`);
  }
}

function throwReferenceError() {
  try {
    // eslint-disable-next-line no-undef
    const x = undeclaredVariable + 1; // ReferenceError
  } catch (e) {
    console.error(`ReferenceError: ${e.message}\n    at throwReferenceError (errors.js:40)`);
  }
}

function throwConsoleError() {
  console.error(
    "API Error 500: Internal Server Error",
    { endpoint: "/api/v1/users", method: "POST", status: 500, body: { message: "Database connection timeout" } }
  );
}

function throwConsoleWarn() {
  console.warn("Warning: Component 'UserCard' is using deprecated prop 'username'. Use 'user.name' instead.");
  console.warn("Warning: Missing key prop in list rendered at UsersPage.jsx:42.");
}

function triggerErrors() {
  throwTypeError();
  throwConsoleError();
  setTimeout(() => {
    console.error("AsyncError: fetch to /api/data failed after 3 retries — NetworkError: Failed to fetch.");
  }, 300);
}

function triggerWarnings() {
  throwConsoleWarn();
  console.warn("Accessibility: Button element at .hero-buttons > button:nth-child(2) has no accessible name.");
  console.warn("CSS: Property 'overflow-wrap' not supported in Safari < 13. Use 'word-wrap' as fallback.");
}

function triggerPromiseRejection() {
  // Intentional: unhandled rejection
  Promise.reject(new Error("UnhandledRejection: Failed to load user preferences from localStorage — QuotaExceededError"));
}

async function throwFetchError() {
  try {
    const res = await fetch("https://httpstat.us/404");
    if (!res.ok) {
      console.error(`FetchError: GET https://httpstat.us/404 returned ${res.status} ${res.statusText}`);
    }
  } catch (e) {
    console.error(`NetworkError: fetch failed — ${e.message}`);
  }
}

function throwJsonError() {
  try {
    const broken = '{ "name": "Bob", "version": 3.0.0, "active": true }'; // invalid JSON
    JSON.parse(broken);
  } catch (e) {
    console.error(`SyntaxError: JSON.parse failed — ${e.message}\n    Input: '{ "name": "Bob", "version": 3.0.0, ... }'`);
  }
}
