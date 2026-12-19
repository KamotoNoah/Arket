import {paymentMethod, paymentMethods} from "./catalog";

// Suggested picker order only. Never reorder the options a trader selected or signed.
// Prefer commonly offered local and instant methods. See ARCHITECTURE.md for sources.
export const preferredMethods = {
  USD: ["zelle", "strike", "cashapp", "venmo", "paypal", "wise", "usdt", "usdc", "ach", "domestic-wire"],
  EUR: ["sepa-instant", "revolut", "wise", "bizum", "paypal", "sepa", "n26", "tikkie", "satispay", "mbway"],
  JPY: ["zengin"],
  GBP: ["faster", "revolut", "wise", "paypal", "monese"],
  AUD: ["payid", "wise", "paypal", "revolut"],
  CAD: ["interac", "shakepay", "wise", "paypal"],
  CHF: ["twint", "revolut", "wise"],
  CNY: ["alipay", "wechatpay"],
  SEK: ["swish", "revolut", "wise"],
  MXN: ["spei", "mercadopago", "codi"],
  RUB: ["sbp", "sberbank", "tinkoff"],
  BRL: ["pix", "mercadopago"],
  CLP: ["mercadopago"],
  INR: ["upi", "gpay", "imps", "neft", "rtgs"],
  PLN: ["blik", "revolut", "wise"],
  ARS: ["mercadopago"],
  COP: ["nequi", "mercadopago"],
  PEN: ["mercadopago"],
  UYU: ["mercadopago"],
  IDR: ["gopay"],
  CRC: ["sinpe"],
  KES: ["mpesa"],
  PHP: ["pouch"],
  THB: ["promptpay", "linepay"],
  TWD: ["linepay"],
  TZS: ["mpesa"],
  ETB: ["mpesa"],
};

const byCurrency = new Map(Object.entries(preferredMethods).map(([code, ids]) => [
  code, [...ids.map(id => paymentMethod(id)!), ...paymentMethods.filter(method => !ids.includes(method.id))],
]));

export function paymentMethodsForCurrency(currency: string): readonly (typeof paymentMethods)[number][] {
  return byCurrency.get(currency) ?? paymentMethods;
}
