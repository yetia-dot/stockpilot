// StockPilot settings. Fill these in from Supabase:
// Project Settings > API > "Project URL" and the "anon public" key.
// The anon key is meant to be public; the database rules (RLS) protect the data.
// NEVER put the "service_role" key in this file.
window.STOCKPILOT_CONFIG = {
  SUPABASE_URL: "https://vvasljzmveimnnkfvogr.supabase.co",
  SUPABASE_ANON_KEY: "sb_publishable_7ZDyoc7UEgCTFnta-Nw8UA_goBaaCdT",
  CURRENCY: "ETB",
  SHOP_INFO: { name: "YOUR SHOP LTD", tin: "0012345678", tel: "+251 9xx xxx xxx", store: "Main" },
};
