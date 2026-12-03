import { describe, expect, it } from "vitest";
import { createOrgSchema, updateOrgSchema } from "../src/validators/org.validator";

describe("organization email validation", () => {
  it("requires a valid email when creating an organization", () => {
    expect(createOrgSchema.safeParse({ name: "Example Org" }).success).toBe(false);
    expect(createOrgSchema.safeParse({ name: "Example Org", email: "not-an-email" }).success).toBe(false);
    expect(createOrgSchema.safeParse({ name: "Example Org", email: "owner@example.com" }).success).toBe(true);
  });

  it("does not require an email for organization updates", () => {
    expect(updateOrgSchema.safeParse({ name: "Updated Org" }).success).toBe(true);
  });
});
