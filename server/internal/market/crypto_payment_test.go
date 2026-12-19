package market

import "testing"

func TestExternalCryptoPaymentOptions(t *testing.T) {
	if !ValidPaymentMethods([]string{"usdt", "usdc", "xmr"}) {
		t.Fatal("expected the three external payment options to be available together")
	}
	for method, name := range map[string]string{"usdt": "USDT", "usdc": "USDC", "xmr": "Monero (XMR)"} {
		if PaymentMethodName(method) != name || MethodSpeedClass(method) != SpeedStandard {
			t.Errorf("incorrect label or payment window for %s", method)
		}
	}
}
