"""Run these report checks inside the pinned SlowBooks Pro checkout."""

import json
from decimal import Decimal


def test_cloudflare_ledger_baseline(client, seed_accounts, seed_customer):
    def post(path, body):
        response = client.post(path, json=body)
        assert response.status_code in (200, 201), response.text
        return response.json()

    def report(name, **params):
        response = client.get(
            "/api/reports/" + name,
            params={"basis": "accrual", **params},
        )
        assert response.status_code == 200, response.text
        return json.loads(response.text, parse_float=Decimal)

    def entry(day, memo, first, second, amount):
        post(
            "/api/journal",
            {
                "date": day,
                "description": memo,
                "lines": [
                    {"account_id": seed_accounts[first].id, "debit": amount},
                    {"account_id": seed_accounts[second].id, "credit": amount},
                ],
            },
        )

    entry("2025-12-31", "Opening capital", "1000", "3000", "100.00")
    entry("2025-12-31", "Cash sale", "1000", "4000", "20.00")
    invoice = post(
        "/api/invoices",
        {
            "customer_id": seed_customer.id,
            "date": "2026-01-10",
            "due_date": "2026-02-10",
            "tax_rate": "0.0667",
            "lines": [{"description": "Service", "quantity": "1", "rate": "120.00"}],
        },
    )
    post(
        "/api/payments",
        {
            "customer_id": seed_customer.id,
            "date": "2026-01-20",
            "amount": "128.00",
            "method": "check",
            "deposit_to_account_id": seed_accounts["1000"].id,
            "allocations": [{"invoice_id": invoice["id"], "amount": "128.00"}],
        },
    )
    vendor = post("/api/vendors", {"name": "Fixture Vendor"})
    post(
        "/api/bills",
        {
            "vendor_id": vendor["id"],
            "bill_number": "COST-01",
            "date": "2026-01-31",
            "lines": [
                {
                    "description": "Service supplies",
                    "account_id": seed_accounts["6400"].id,
                    "quantity": "1",
                    "rate": "40.00",
                },
            ],
        },
    )
    # Post this as a dated journal correction. Native voids use the original date.
    entry("2026-02-01", "Reverse vendor cost", "2000", "6400", "40.00")

    for start, end, expected in [
        ("2025-12-31", "2025-12-31", 20),
        ("2026-01-01", "2026-01-31", 80),
        ("2026-02-01", "2026-02-01", 40),
    ]:
        assert (
            report("profit-loss", start_date=start, end_date=end)["net_income"]
            == expected
        )

    for day, expected in [
        ("2026-01-19", (248, 8, 240)),
        ("2026-01-31", (248, 48, 200)),
        ("2026-02-01", (248, 8, 240)),
    ]:
        sheet = report("balance-sheet", as_of_date=day)
        totals = tuple(
            sheet[key] for key in ("total_assets", "total_liabilities", "total_equity")
        )
        assert totals == expected

    jan_sheet = report("balance-sheet", as_of_date="2026-01-31")
    computed_equity = {
        row["line"]: row["amount"] for row in jan_sheet["equity"] if "line" in row
    }
    assert computed_equity == {"retained_earnings": 20, "net_income": 80}

    for day, expected in [("2026-01-19", 128), ("2026-01-20", 0)]:
        response = client.get("/api/reports/ar-aging", params={"as_of_date": day})
        assert response.status_code == 200, response.text
        assert (
            json.loads(response.text, parse_float=Decimal)["totals"]["total"]
            == expected
        )

    ledger = report("general-ledger", start_date="2025-12-30", end_date="2026-01-31")
    signed_rows = {
        row["account_number"]: row["total_debit"] - row["total_credit"]
        for row in ledger["accounts"]
    }
    assert signed_rows == {
        "1000": 248,
        "1100": 0,
        "2000": -40,
        "2200": -8,
        "3000": -100,
        "4000": -140,
        "6400": 40,
    }
    assert sum(signed_rows.values()) == 0

    # Close the Books through January 31. A late bill dated in January is
    # refused. The same bill posts in February, and January stays the same.
    def late_bill(day):
        return client.post(
            "/api/journal",
            json={
                "date": day,
                "description": "January utilities bill",
                "lines": [
                    {"account_id": seed_accounts["6400"].id, "debit": "15.00"},
                    {"account_id": seed_accounts["2000"].id, "credit": "15.00"},
                ],
            },
        )

    closed = client.put("/api/settings", json={"closing_date": "2026-01-31"})
    assert closed.status_code == 200, closed.text
    refused = late_bill("2026-01-28")
    assert 400 <= refused.status_code < 500, refused.text
    assert late_bill("2026-02-05").status_code in (200, 201)

    sheet = report("balance-sheet", as_of_date="2026-01-31")
    assert (sheet["total_assets"], sheet["total_liabilities"], sheet["total_equity"]) == (
        248,
        48,
        200,
    )
    assert report("profit-loss", start_date="2026-02-01", end_date="2026-02-05")[
        "net_income"
    ] == 25



def test_cloudflare_ledger_cash_basis(client, seed_accounts, seed_customer):
    """Partial receipts of a taxed Invoice and partial payments of a Bill.
    The Worker test "Cash-basis reports match the SlowBooks Pro reference
    fixture" posts the same events and expects the same amounts."""

    def post(path, body):
        response = client.post(path, json=body)
        assert response.status_code in (200, 201), response.text
        return response.json()

    def report(name, **params):
        response = client.get("/api/reports/" + name, params=params)
        assert response.status_code == 200, response.text
        return json.loads(response.text, parse_float=Decimal)

    def entry(day, memo, first, second, amount):
        post(
            "/api/journal",
            {
                "date": day,
                "description": memo,
                "lines": [
                    {"account_id": seed_accounts[first].id, "debit": amount},
                    {"account_id": seed_accounts[second].id, "credit": amount},
                ],
            },
        )

    entry("2025-12-31", "Opening capital", "1000", "3000", "100.00")
    entry("2025-12-31", "Cash sale", "1000", "4000", "20.00")
    invoice = post(
        "/api/invoices",
        {
            "customer_id": seed_customer.id,
            "date": "2026-01-10",
            "due_date": "2026-02-10",
            "tax_rate": "0.0667",
            "lines": [{"description": "Service", "quantity": "1", "rate": "120.00"}],
        },
    )
    vendor = post("/api/vendors", {"name": "Fixture Vendor"})
    bill = post(
        "/api/bills",
        {
            "vendor_id": vendor["id"],
            "bill_number": "COST-01",
            "date": "2026-01-15",
            "lines": [
                {
                    "description": "Service supplies",
                    "account_id": seed_accounts["6400"].id,
                    "quantity": "1",
                    "rate": "40.00",
                },
            ],
        },
    )
    for day in ("2026-01-20", "2026-02-05"):
        post(
            "/api/payments",
            {
                "customer_id": seed_customer.id,
                "date": day,
                "amount": "64.00",
                "method": "check",
                "deposit_to_account_id": seed_accounts["1000"].id,
                "allocations": [{"invoice_id": invoice["id"], "amount": "64.00"}],
            },
        )
    for day, amount in (("2026-01-25", "10.00"), ("2026-02-10", "30.00")):
        post(
            "/api/bill-payments",
            {
                "vendor_id": vendor["id"],
                "date": day,
                "amount": amount,
                "method": "check",
                "pay_from_account_id": seed_accounts["1000"].id,
                "allocations": [{"bill_id": bill["id"], "amount": amount}],
            },
        )

    periods = [
        ("2025-12-31", "2025-12-31"),
        ("2026-01-01", "2026-01-31"),
        ("2026-02-01", "2026-02-28"),
    ]
    for basis, expected in (("cash", [20, 50, 30]), ("accrual", [20, 80, 0])):
        assert [
            report("profit-loss", basis=basis, start_date=start, end_date=end)["net_income"]
            for start, end in periods
        ] == expected

    for basis, day, expected in [
        ("cash", "2026-01-31", (174, 4, 170)),
        ("cash", "2026-02-28", (208, 8, 200)),
        ("accrual", "2026-01-31", (238, 38, 200)),
    ]:
        sheet = report("balance-sheet", basis=basis, as_of_date=day)
        totals = tuple(
            sheet[key] for key in ("total_assets", "total_liabilities", "total_equity")
        )
        assert totals == expected, (basis, day, totals)
