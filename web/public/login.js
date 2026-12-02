// The login page loads without the app's modules: its few texts in English when the stored choice or the
// browser says so (same rule as web/ui/i18n.ts), German otherwise; and which error the server named.
(() => {
  const texts = {
    brand: "Diabetes diary",
    login: "Log in",
    user: "Username",
    password: "Password",
    wrong: "Wrong password.",
    wait: "Too many wrong passwords. Please try again in a quarter of an hour.",
  };
  const pick = () => {
    let stored = null;
    try {
      stored = localStorage.getItem("language");
    } catch {
      // private mode: follow the browser
    }
    if (stored === "de" || stored === "en") return stored;
    const wanted = navigator.languages?.length ? navigator.languages : [navigator.language];
    for (const tag of wanted) {
      const base = String(tag || "")
        .slice(0, 2)
        .toLowerCase();
      if (base === "de" || base === "en") return base;
    }
    return "de";
  };
  if (pick() === "en") {
    document.documentElement.lang = "en";
    document.title = "Log in · Diary";
    for (const node of document.querySelectorAll("[data-l]")) node.textContent = texts[node.getAttribute("data-l")];
  }
  document.getElementById("login-error").hidden = !location.search.includes("error=1");
  document.getElementById("login-wait").hidden = !location.search.includes("error=wait");
})();
