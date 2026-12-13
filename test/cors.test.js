process.env.FRONTEND_ORIGIN ||= "http://localhost:3001";

const request = require("supertest");
const prisma = require("../db/prisma");
const { app, server } = require("../app");

const frontendOrigin = "https://ashley-cherry-todo-list.onrender.com";

afterAll(async () => {
  await prisma.$disconnect();
  await new Promise((resolve) => server.close(resolve));
});

it("allows the deployed frontend origin for credentialed API requests", async () => {
  const response = await request(app)
    .options("/api/users/logon")
    .set("Origin", frontendOrigin)
    .set("Access-Control-Request-Method", "POST")
    .set("Access-Control-Request-Headers", "content-type");

  expect(response.status).toBe(204);
  expect(response.headers["access-control-allow-origin"]).toBe(frontendOrigin);
  expect(response.headers["access-control-allow-credentials"]).toBe("true");
});
