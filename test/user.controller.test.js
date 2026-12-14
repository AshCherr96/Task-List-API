require("dotenv").config();
process.env.RECAPTCHA_BYPASS ||= "test-recaptcha-bypass";
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;

const waitForRouteHandlerCompletion = require("./waitForRouteHandlerCompletion");
const prisma = require("../db/prisma");
const httpMocks = require("node-mocks-http");
const { EventEmitter } = require("node:events");
const { register, logoff, logon } = require("../controllers/userController");
const jwtMiddleware = require("../middleware/jwtMiddleware");
const { router: analyticsRoutes, hasManagerRole } = require("../routes/analyticsRoutes");
const jwt = require("jsonwebtoken");

const cookie = require("cookie");

let saveRes = null;
let saveData = null;
let registerRes = null;
let loginRes = null;
let saveReq = null;
let jwtCookie;

function MockResponseWithCookies() {
  const res = httpMocks.createResponse({
    eventEmitter: EventEmitter,
  });

  res.cookie = (name, value, options = {}) => {
    const serialized = cookie.serialize(name, String(value), options);
    let currentHeader = res.getHeader("Set-Cookie");
    if (currentHeader === undefined) {
      currentHeader = [];
    }
    currentHeader.push(serialized);
    res.setHeader("Set-Cookie", currentHeader);
  };

  return res;
}

beforeAll(async () => {
  await prisma.task.deleteMany();
  await prisma.user.deleteMany();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("testing logon, register, and logoff", () => {
  it("33. A user can be registered.", async () => {
    const req = httpMocks.createRequest({
      method: "POST",
      body: { name: "Bob", email: "bob@sample.com", password: "Pa$$word20" },
    });
    req.headers = { "X-Recaptcha-Test": process.env.RECAPTCHA_BYPASS };
    saveRes = MockResponseWithCookies();
    await waitForRouteHandlerCompletion(register, req, saveRes);
    registerRes = saveRes;
    expect(saveRes.statusCode).toBe(201);
  });

  it("34. The user can logon.", async () => {
    const req = httpMocks.createRequest({
      method: "POST",
      body: { email: "bob@sample.com", password: "Pa$$word20" },
    });
    saveRes = MockResponseWithCookies();
    await waitForRouteHandlerCompletion(logon, req, saveRes);
    loginRes = saveRes;
    expect(saveRes.statusCode).toBe(200);
  });

  it("35. A string in the cookie array starts with jwt=.", () => {
    const setCookieArray = loginRes.get("Set-Cookie");
    jwtCookie = setCookieArray.find((str) => str.startsWith("jwt="));
    expect(jwtCookie).toBeDefined();
  });

  it("36. That string contains HttpOnly;.", () => {
    expect(jwtCookie).toContain("HttpOnly");
    expect(jwtCookie).toContain("SameSite=Strict");
    expect(jwtCookie).not.toContain("Secure");
  });

  it("37. The returned data from the register has the expected name.", () => {
    saveData = registerRes._getJSONData();
    expect(saveData.name).toBe("Bob");
  });

  it("38. The returned data contains a csrfToken.", () => {
    saveData = registerRes._getJSONData();
    expect(saveData.csrfToken).toBeDefined();
  });

  it("39. You can now logoff.", async () => {
    const req = httpMocks.createRequest({
      method: "POST",
    });
    saveRes = MockResponseWithCookies();
    req.cookies = { jwt: jwt.sign({ id: 1, csrfToken: registerRes._getJSONData().csrfToken }, process.env.JWT_SECRET, { expiresIn: "1h" }) };
    req.headers = { "X-CSRF-TOKEN": registerRes._getJSONData().csrfToken };
    await waitForRouteHandlerCompletion(logoff, req, saveRes);
    expect(saveRes.statusCode).toBe(200);
  });

  it("40. The logoff clears the cookie.", () => {
    const setCookieArray = saveRes.get("Set-Cookie");
    jwtCookie = setCookieArray.find((str) => str.startsWith("jwt="));
    expect(jwtCookie).toContain("Jan 1970");
  });

  it("41. A logon attempt with a bad password returns a 401.", async () => {
    const req = httpMocks.createRequest({
      method: "POST",
      body: { email: "bob@sample.com", password: "bad password" },
    });
    saveRes = MockResponseWithCookies();
    await waitForRouteHandlerCompletion(logon, req, saveRes);
    expect(saveRes.statusCode).toBe(401);
  });

  it("42. You can't register with an email address that is already registered.", async () => {
    const req = httpMocks.createRequest({
      method: "POST",
      body: { name: "Bob", email: "bob@sample.com", password: "Pa$$word20" },
    });
    req.headers = { "X-Recaptcha-Test": process.env.RECAPTCHA_BYPASS };
    saveRes = MockResponseWithCookies();
    await waitForRouteHandlerCompletion(register, req, saveRes);
    expect(saveRes.statusCode).toBe(400);
  });

  it("43. A user can register using the test bypass header when no token is in the body.", async () => {
    const req = httpMocks.createRequest({
      method: "POST",
      body: {
        name: "Charlie",
        email: "charlie@sample.com",
        password: "Pa$$word20",
      },
    });
    req.headers = { "X-Recaptcha-Test": process.env.RECAPTCHA_BYPASS };
    saveRes = MockResponseWithCookies();
    await waitForRouteHandlerCompletion(register, req, saveRes);
    expect(saveRes.statusCode).toBe(201);
  });

  it("44. The test bypass is rejected outside test mode.", async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const req = httpMocks.createRequest({
        method: "POST",
        body: { name: "Production Check", email: "production-check@example.com", password: "Pa$$word20" },
      });
      req.headers = { "X-Recaptcha-Test": process.env.RECAPTCHA_BYPASS };
      saveRes = MockResponseWithCookies();
      await waitForRouteHandlerCompletion(register, req, saveRes);
      expect(saveRes.statusCode).toBe(400);
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });
});

describe("reCAPTCHA verification", () => {
  let originalNodeEnv;
  let originalRecaptchaSecret;

  beforeEach(() => {
    originalNodeEnv = process.env.NODE_ENV;
    originalRecaptchaSecret = process.env.RECAPTCHA_SECRET;
    process.env.NODE_ENV = "production";
  });

  afterEach(() => {
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
    if (originalRecaptchaSecret === undefined) {
      delete process.env.RECAPTCHA_SECRET;
    } else {
      process.env.RECAPTCHA_SECRET = originalRecaptchaSecret;
    }
    jest.restoreAllMocks();
  });

  function makeRequest() {
    return httpMocks.createRequest({
      method: "POST",
      body: {
        name: "Test User",
        email: "recaptcha@example.com",
        password: "Pa$$word20",
        recaptchaToken: "test-token",
      },
    });
  }

  it("reports missing server-side reCAPTCHA configuration", async () => {
    delete process.env.RECAPTCHA_SECRET;
    jest.spyOn(console, "error").mockImplementation(() => {});
    const fetchSpy = jest.spyOn(global, "fetch");
    const res = MockResponseWithCookies();

    await register(makeRequest(), res, jest.fn());

    expect(res.statusCode).toBe(500);
    expect(res._getJSONData()).toEqual({
      message: "Registration verification is not configured.",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("registers a user when Google verifies the token", async () => {
    process.env.RECAPTCHA_SECRET = "test-secret";
    const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ success: true }),
    });
    const req = makeRequest();
    const res = MockResponseWithCookies();
    const next = jest.fn();

    await register(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(201);
    const jwtCookie = res.get("Set-Cookie").find((value) => value.startsWith("jwt="));
    expect(jwtCookie).toContain("HttpOnly");
    expect(jwtCookie).toContain("Secure");
    expect(jwtCookie).toContain("SameSite=None");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, options] = fetchSpy.mock.calls[0];
    expect(url).toBe("https://www.google.com/recaptcha/api/siteverify");
    expect(options.method).toBe("POST");
    expect(options.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    const params = new URLSearchParams(options.body);
    expect(params.get("secret")).toBe("test-secret");
    expect(params.get("response")).toBe("test-token");
  });

  it("clears the production cookie with matching cross-site attributes", () => {
    const req = httpMocks.createRequest({ method: "POST" });
    const res = MockResponseWithCookies();

    logoff(req, res);

    const jwtCookie = res.get("Set-Cookie").find((value) => value.startsWith("jwt="));
    expect(jwtCookie).toContain("HttpOnly");
    expect(jwtCookie).toContain("Secure");
    expect(jwtCookie).toContain("SameSite=None");
    expect(jwtCookie).toContain("Jan 1970");
  });

  it("keeps non-production cookies strict", () => {
    process.env.NODE_ENV = "test";
    const req = httpMocks.createRequest({ method: "POST" });
    const res = MockResponseWithCookies();

    logoff(req, res);

    const jwtCookie = res.get("Set-Cookie").find((value) => value.startsWith("jwt="));
    expect(jwtCookie).toContain("HttpOnly");
    expect(jwtCookie).not.toContain("Secure");
    expect(jwtCookie).toContain("SameSite=Strict");
    expect(jwtCookie).toContain("Jan 1970");
  });

  it("rejects a token Google does not verify", async () => {
    process.env.RECAPTCHA_SECRET = "test-secret";
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(global, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: false,
        "error-codes": ["invalid-input-secret"],
      }),
    });
    const res = MockResponseWithCookies();

    await register(makeRequest(), res, jest.fn());

    expect(res.statusCode).toBe(400);
    expect(res._getJSONData()).toEqual({
      message: "Bot verification failed. Please complete the reCAPTCHA.",
    });
  });

  it("reports when Google's verification service cannot be reached", async () => {
    process.env.RECAPTCHA_SECRET = "test-secret";
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(global, "fetch").mockRejectedValue(new Error("network unavailable"));
    const res = MockResponseWithCookies();

    await register(makeRequest(), res, jest.fn());

    expect(res.statusCode).toBe(502);
    expect(res._getJSONData()).toEqual({
      message: "Unable to verify reCAPTCHA right now. Please try again.",
    });
  });
});

describe("Testing JWT middleware", () => {
  it("61. jwtMiddleware returns a 401 if the JWT cookie is not present in the req.", async () => {
    const req = httpMocks.createRequest({ method: "POST" });
    saveRes = MockResponseWithCookies();
    await waitForRouteHandlerCompletion(jwtMiddleware, req, saveRes);
    expect(saveRes.statusCode).toBe(401);
  });

  it("62. Returns a 401 if the JWT is invalid.", async () => {
    const req = httpMocks.createRequest({ method: "POST" });
    saveRes = MockResponseWithCookies();
    const badToken = jwt.sign({ id: 5, csrfToken: "badToken" }, "badSecret", {
      expiresIn: "1h",
    });
    req.cookies = { jwt: badToken };
    await waitForRouteHandlerCompletion(jwtMiddleware, req, saveRes);
    expect(saveRes.statusCode).toBe(401);
  });

  it("63. Returns a 401 if the JWT is valid but the CSRF token isn't.", async () => {
    const req = httpMocks.createRequest({ method: "POST" });
    saveRes = MockResponseWithCookies();
    const validToken = jwt.sign({ id: 5, csrfToken: "badtoken" }, process.env.JWT_SECRET, {
      expiresIn: "1h",
    });
    req.cookies = { jwt: validToken };
    req.headers = {};
    req.headers["X-CSRF-TOKEN"] = "goodtoken";
    await waitForRouteHandlerCompletion(jwtMiddleware, req, saveRes);
    expect(saveRes.statusCode).toBe(401);
  });

  it("64. Calls next() if both the token and the jwt are good.", async () => {
    const req = httpMocks.createRequest({ method: "POST" });
    saveRes = MockResponseWithCookies();
    const validToken = jwt.sign({ id: 5, csrfToken: "goodtoken" }, process.env.JWT_SECRET, {
      expiresIn: "1h",
    });
    req.cookies = { jwt: validToken };
    req.headers = {};
    req.headers["X-CSRF-TOKEN"] = "goodtoken";
    const next = await waitForRouteHandlerCompletion(jwtMiddleware, req, saveRes);
    saveReq = req;
    expect(next).toHaveBeenCalled();
  });

  it("65. If both the token and the jwt are good, req.user.id has the appropriate value.", () => {
    expect(saveReq.user.id).toBe(5);
  });

  it("65a. If the JWT includes roles, req.user.roles is stored on the request.", async () => {
    const req = httpMocks.createRequest({ method: "POST" });
    saveRes = MockResponseWithCookies();
    const validToken = jwt.sign({ id: 9, csrfToken: "goodtoken", roles: "manager,editor" }, process.env.JWT_SECRET, {
      expiresIn: "1h",
    });
    req.cookies = { jwt: validToken };
    req.headers = {};
    req.headers["X-CSRF-TOKEN"] = "goodtoken";
    const next = await waitForRouteHandlerCompletion(jwtMiddleware, req, saveRes);
    expect(next).toHaveBeenCalled();
    expect(req.user.roles).toBe("manager,editor");
  });

  it("65b. If the JWT omits roles, middleware loads the user's role list from the database before authorizing a manager route.", async () => {
    const user = await prisma.user.create({
      data: {
        email: "manager-db-role@example.com",
        name: "Manager DB Role",
        hashedPassword: "placeholder-hash", 
        roles: "manager,editor",
      },
    });

    const req = httpMocks.createRequest({ method: "POST" });
    saveRes = MockResponseWithCookies();
    const validToken = jwt.sign({ id: user.id, csrfToken: "goodtoken" }, process.env.JWT_SECRET, {
      expiresIn: "1h",
    });

    req.cookies = { jwt: validToken };
    req.headers = { "X-CSRF-TOKEN": "goodtoken" };

    const next = await waitForRouteHandlerCompletion(jwtMiddleware, req, saveRes);
    expect(next).toHaveBeenCalled();
    expect(req.user.roles).toBe("manager,editor");
  });
});

describe("Testing manager access control", () => {
  it("66. hasManagerRole returns true for manager roles and false otherwise.", () => {
    expect(hasManagerRole("manager,editor")).toBe(true);
    expect(hasManagerRole("editor,viewer")).toBe(false);
    expect(hasManagerRole()).toBe(false);
  });

  it("67. A non-manager receives 401 when accessing analytics routes.", async () => {
    const req = httpMocks.createRequest({ method: "GET", user: { id: 1, roles: "editor" } });
    const res = MockResponseWithCookies();
    const next = jest.fn();
    await analyticsRoutes.requireManager(req, res, next);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("68. A manager receives access to analytics routes.", async () => {
    const req = httpMocks.createRequest({ method: "GET", user: { id: 1, roles: "manager,editor" } });
    const res = MockResponseWithCookies();
    const next = jest.fn();
    await analyticsRoutes.requireManager(req, res, next);
    expect(next).toHaveBeenCalled();
    expect(res.statusCode).not.toBe(401);
  });
});
