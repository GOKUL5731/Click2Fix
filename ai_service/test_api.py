import unittest
from fastapi.testclient import TestClient
from app.main import app


class ApiTests(unittest.TestCase):
    def test_price_levels(self):
        with TestClient(app) as client:
            self.assertEqual(client.get("/health").status_code, 200)
            minimums = []
            for level in ("low", "medium", "high", "critical"):
                response = client.post("/ai/predict-price", json={"category": "plumbing", "urgency": level})
                self.assertEqual(response.status_code, 200)
                data = response.json()
                self.assertGreater(data["maxPrice"], data["minPrice"])
                minimums.append(data["minPrice"])
            self.assertEqual(minimums, sorted(set(minimums)))
            self.assertEqual(client.post("/ai/predict-price", json={"category": "x", "urgency": "bad"}).status_code, 422)
