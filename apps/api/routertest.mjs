// Throwaway in-cluster validation for the local/cloud router.
const B = "http://localhost:4000";
const j = async (p, o) => {
  const r = await fetch(B + p, o);
  return r.json();
};
async function main() {
  const u = "c2_" + Math.random().toString(36).slice(2);
  const s = await j("/api/auth/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ displayName: u, passcode: "strongpass123" })
  });
  const A = { Authorization: "Bearer " + s.token, "Content-Type": "application/json" };
  const chat = (message) =>
    j("/api/ai/chat", { method: "POST", headers: A, body: JSON.stringify({ message, scope: "conversation" }) });

  const cases = [
    ["short", "Reply with exactly: OK", "local"],
    ["deep-reasoning", "Think step by step and reply with exactly: OK", "cloud"],
    ["sensitive+deep", "My password is hunter2. Think step by step about my account.", "local"]
  ];
  let pass = 0;
  for (const [label, msg, expect] of cases) {
    const r = await chat(msg);
    const ok = r.route === expect;
    if (ok) pass++;
    console.log(
      `${ok ? "PASS" : "FAIL"}  ${label}: route=${r.route} reason=${r.reason} (expected ${expect}) reply=${JSON.stringify((r.reply || "").slice(0, 30))}`
    );
  }
  console.log(`RESULT: ${pass}/${cases.length} passed`);
}
main().catch((e) => {
  console.error("ERR", e);
  process.exit(1);
});
