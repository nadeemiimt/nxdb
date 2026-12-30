import os
import unittest

from rowtruth_client import RowtruthClient, RowtruthError


BASE = os.environ.get("ROWTRUTH_URL", "http://127.0.0.1:8787")
USER = os.environ.get("ROWTRUTH_USER")
PASSWORD = os.environ.get("ROWTRUTH_PASSWORD")
ROW_ID = os.environ.get("ROWTRUTH_ROW_ID", "1")


class PythonClientTest(unittest.TestCase):
    def setUp(self) -> None:
        self.client = RowtruthClient(BASE, USER, PASSWORD)

    def test_agent_operations(self) -> None:
        saved = self.client.save_fact(
            "Customer acme is on the monthly plan",
            {"table": "subscriptions", "rowId": ROW_ID},
        )
        self.assertEqual(saved["status"], "active")
        fact_id = saved["facts"][0]["id"]

        lookup = self.client.lookup_facts({"table": "subscriptions", "rowId": ROW_ID})
        self.assertGreaterEqual(len(lookup["liveFacts"]), 1)
        self.assertEqual(lookup["records"][0]["row"]["plan"], "monthly")

        freshness = self.client.check_freshness(
            {"table": "subscriptions", "rowId": ROW_ID}
        )
        self.assertIn("changed", freshness)

        receipt = self.client.write_record(
            "subscriptions", ROW_ID, {"plan": "annual"}
        )
        self.assertEqual(receipt["row"]["plan"], "annual")

        why = self.client.explain_retirement(fact_id)
        self.assertEqual(why["status"], "retired")
        self.assertTrue(why["reason"])

    def test_missing_credentials_fail_when_auth_is_on(self) -> None:
        if os.environ.get("ROWTRUTH_AUTH") != "1":
            self.skipTest("auth probe only runs against the secured server")
        bare = RowtruthClient(BASE)
        with self.assertRaises(RowtruthError) as raised:
            bare.lookup_facts({"table": "subscriptions", "rowId": ROW_ID})
        self.assertEqual(raised.exception.status, 401)


if __name__ == "__main__":
    unittest.main()
