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

  it("lets settings saves keep a blank email but rejects a malformed one", () => {
    // What the Settings pages send for an org that has no email on file.
    expect(updateOrgSchema.safeParse({ name: "Updated Org", email: "" }).success).toBe(true);
    expect(updateOrgSchema.safeParse({ name: "Updated Org", email: "owner@example.com" }).success).toBe(true);
    expect(updateOrgSchema.safeParse({ name: "Updated Org", email: "not-an-email" }).success).toBe(false);
  });
});
