export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startErpSender } = await import("@/lib/erp");
    startErpSender();
  }
}
