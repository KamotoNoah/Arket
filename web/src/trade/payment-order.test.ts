import assert from "node:assert/strict";
import {test} from "node:test";
import {currencies, paymentMethods, paymentMethod, validPaymentMethods, validStoredPaymentMethods} from "./catalog";
import {methodAvailable} from "./payment-timing";
import {paymentMethodsForCurrency, preferredMethods} from "./payment-order";

test("currency suggestions are a prefix, keeping the other methods in catalog order", () => {
  const baseline = paymentMethods.map(method => method.id);
  const preferences = new Map(Object.entries(preferredMethods));
  for (const [code, ids] of preferences) {
    assert.ok(currencies.some(c => c.code === code), code);
    assert.equal(new Set(ids).size, ids.length, code);
    for (const id of ids) {
      assert.ok(paymentMethod(id), id);
      assert.ok(methodAvailable(id, code), code + " " + id);
    }
  }
  for (const code of [...currencies.map(c => c.code), "", "XYZ", "constructor"]) {
    const first = preferences.get(code) ?? [];
    const ids = paymentMethodsForCurrency(code).map(method => method.id);
    assert.deepEqual(ids, [...first, ...baseline.filter(id => !first.includes(id))], code);
    assert.equal(ids.length, baseline.length, code);
  }
  assert.deepEqual(paymentMethods.map(method => method.id), baseline);
  assert.equal(paymentMethodsForCurrency("XAU"), paymentMethods);
  assert.equal(paymentMethodsForCurrency("BTC"), paymentMethods);
});

test("common local transfers lead the picker, with SEPA Instant before standard SEPA", () => {
  const first = {USD:"zelle", EUR:"sepa-instant", GBP:"faster", CAD:"interac", JPY:"zengin", BRL:"pix", INR:"upi", KES:"mpesa", MXN:"spei"};
  for (const [code, id] of Object.entries(first)) assert.equal(paymentMethodsForCurrency(code)[0].id, id);
  const eur = paymentMethodsForCurrency("EUR").map(m => m.id);
  assert.ok(eur.indexOf("sepa-instant") < eur.indexOf("sepa"));
});

test("retired in-person cash is recognized only in stored terms", () => {
  assert.equal(paymentMethod("cash"), undefined);
  assert.equal(methodAvailable("cash", "USD"), false);
  assert.equal(validPaymentMethods(["cash"]), false);
  assert.equal(validPaymentMethods(["cashapp","cash-mail","cash-deposit"]), true);
  assert.equal(validStoredPaymentMethods(["cash","wise"]), true);
  assert.equal(validStoredPaymentMethods(["cash","cash"]), false);
  assert.equal(validStoredPaymentMethods(["unknown"]), false);
});

test("custom names remain distinct signed methods, separate from the filter category",()=>{
  const names=["My local transfer", "もう一つの銀行", "São Paulo: A + B", "💶".repeat(40)];
  const methods=names.map(name=>"custom:"+name);
  assert.ok(validPaymentMethods(methods));
  assert.ok(validStoredPaymentMethods(methods));
  for (const [i,method] of methods.entries()) {
    assert.equal(paymentMethod(method)?.name, "Custom · "+names[i]);
    assert.equal(paymentMethod(method)?.id,method);
    assert.equal(paymentMethod(method)?.asset,paymentMethod("custom")?.asset);
  }
  for (const method of ["custom","custom:","custom: ","custom: name","custom:name ","custom:A|B",
    "custom:a\nb","custom:a\tb","custom:a\u200bb","custom:\u202e","custom:\ud800","custom:\u0300",
    "custom:"+"x".repeat(41),"unknown:My local transfer"]) {
    assert.equal(validPaymentMethods([method]),false,method);
    assert.equal(validStoredPaymentMethods([method]),false,method);
  }
  assert.equal(validPaymentMethods(["custom:Local Pay","custom:LOCAL PAY"]),false);
  assert.equal(validPaymentMethods(["custom:Zelle","zelle"]),true);
});
