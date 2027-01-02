const { loadEnv } = require("@medusajs/utils");
loadEnv("test", process.cwd());

module.exports = {
  transform: {
    "^.+\\.[jt]s$": [
      "@swc/jest",
      {
        jsc: {
          parser: { syntax: "typescript", decorators: true },
        },
      },
    ],
  },
  testEnvironment: "node",
  moduleFileExtensions: ["js", "ts", "json"],
  modulePathIgnorePatterns: ["dist/", "<rootDir>/.medusa/"],
  setupFiles: ["./integration-tests/setup.js"],
};

if (process.env.TEST_TYPE === "integration:modules") {
  module.exports.testMatch = ["**/src/modules/*/__tests__/**/*.[jt]s"];
  module.exports.testPathIgnorePatterns = ["\\.unit\\.spec\\.[jt]s$"];
} else if (process.env.TEST_TYPE === "integration:http") {
  module.exports.testMatch = ["**/integration-tests/http/*.spec.[jt]s"];
  module.exports.globalSetup = "<rootDir>/integration-tests/port-global-setup.js";
  module.exports.testEnvironment = "<rootDir>/integration-tests/environment.js";
  // Every require('stripe'), including the payment-stripe provider's nested copy, gets the in-memory fake (ADR 0027).
  module.exports.moduleNameMapper = { "^stripe$": "<rootDir>/integration-tests/fake-stripe.ts" };
} else if (process.env.TEST_TYPE === "integration:live") {
  module.exports.testMatch = ["**/integration-tests/live/*.spec.[jt]s"];
} else if (process.env.TEST_TYPE === "unit") {
  module.exports.testMatch = ["**/src/**/__tests__/**/*.unit.spec.[jt]s"];
}

// Files about Medusa's roles alone, which this line doesn't have yet.
if (process.env.TEST_TYPE === "unit" || process.env.TEST_TYPE === "integration:http") {
  module.exports.testPathIgnorePatterns = ["/node_modules/", ...require("./integration-tests/not-yet.json").whole.map(file => `/${file}$`)];
}
