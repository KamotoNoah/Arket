package marketconfig

import (
	"slices"
	"testing"

	"arket/server/internal/market"
)

func TestPaymentAllowlistsRequireCompatibleChoices(t *testing.T) {
	isolated(t)
	for _, input := range []string{
		`{"currencies":["USD"],"payment_methods":["sepa"]}`,
		`{"currencies":["USD"],"payment_methods":["wise","sepa-instant"]}`,
		`{"currencies":["EUR","USD"],"payment_methods":["sepa"]}`,
		`{"payment_methods":["swift"]}`,
		`{"payment_methods":["swift"],"currencies":["EUR"],"swift_profiles":[{"currency":"USD","route":"USD corridor","hours":48}]}`,
	} {
		if _, err := Load(writeFile(t, input)); err == nil {
			t.Errorf("accepted unusable allowlists %s", input)
		}
	}
	for _, tc := range []struct {
		input      string
		currencies []string
	}{
		{`{"payment_methods":["sepa","sepa-instant"]}`, []string{"EUR"}},
		{`{"payment_methods":["swift"],"swift_profiles":[{"currency":"USD","route":"USD corridor","hours":48}]}`, []string{"USD"}},
		{`{"payment_methods":["sepa","swift"],"currencies":["USD","EUR"],"swift_profiles":[{"currency":"USD","route":"USD corridor","hours":48}]}`, []string{"USD", "EUR"}},
		{`{"payment_methods":["wise","sepa"]}`, []string{}},
	} {
		if _, err := Load(writeFile(t, tc.input)); err != nil {
			t.Fatal(tc.input, err)
		}
		if got := market.OfferLimits().Currencies; !slices.Equal(got, tc.currencies) {
			t.Errorf("settings %s advertised %v, want %v", tc.input, got, tc.currencies)
		}
	}
}

func TestOnlyEnabledSEPARequires48Hours(t *testing.T) {
	isolated(t)
	const shortRegular = `{"classes":{"regular":{"min":4,"default":6,"max":12}}}`
	for _, allowlist := range []string{`"payment_methods":["ach"]`, `"payment_methods":["sepa-instant"]`, `"currencies":["USD"]`} {
		if _, err := Load(writeFile(t, `{`+allowlist+`,"payment":`+shortRegular+`}`)); err != nil {
			t.Fatal(allowlist, err)
		}
		for _, option := range market.WindowPolicies() {
			if option.Method == "sepa" || option.Min > option.Default || option.Default > option.Ceil {
				t.Fatalf("advertised disabled or invalid window %+v", option)
			}
		}
	}
	if _, err := Load(writeFile(t, `{"currencies":["EUR"],"payment":`+shortRegular+`}`)); err == nil {
		t.Fatal("short SEPA range accepted")
	}
	if _, err := Load(writeFile(t, `{"payment":`+shortRegular+`}`)); err == nil {
		t.Fatal("default payment catalog bypassed SEPA floor")
	}
}
