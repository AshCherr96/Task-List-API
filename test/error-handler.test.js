const express = require("express");
const request = require("supertest");
const errorHandler = require("../middleware/error-handler");

const app = express();

app.use((req, res, next) => {
  req.requestId = "test-request-id";
  res.setHeader("X-Request-Id", req.requestId);
  next();
});

app.get("/error", (req, res, next) => {
  res.setHeader("X-Test-Error", "true");
  next(new Error(`Test error at ${req.path}`));
});

app.use(errorHandler);

it("returns JSON with the request ID for errors passed to next(err)", async () => {
  const response = await request(app).get("/error");

  expect(response.status).toBe(500);
  expect(response.headers["content-type"]).toMatch(/application\/json/);
  expect(response.body).toEqual({
    error: "Internal Server Error",
    requestId: "test-request-id",
  });
});
