from tcc.privacy.masking import mask_value, minimize


def test_masks_account_identifiers_and_drops_pii():
    raw = {
        "account_number": "5QR12345678",
        "url": "https://api.robinhood.com/accounts/5QR12345678/positions/",
        "email": "someone@example.com",
        "first_name": "Pat",
        "positions": [{"symbol": "SPY", "quantity": "1", "account": "5QR12345678"}],
        "portfolio_equity": "10000.00",
    }
    out = minimize(raw)
    assert out["account_number"] == "****5678"
    assert "5QR12345678" not in str(out)
    assert "email" not in out and "first_name" not in out
    assert out["positions"][0]["symbol"] == "SPY"
    assert out["portfolio_equity"] == "10000.00"


def test_free_text_masking_optional():
    s = "Account 5QR12345678 is fine"
    assert minimize(s) == s
    assert "5QR12345678" not in minimize(s, mask_free_text=True)
    assert mask_value("12") == "****"
