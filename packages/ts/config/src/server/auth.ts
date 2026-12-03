import * as z from "zod";
import { secret } from "../secret";
import { httpUrl } from "./common";

export const oidcSection = z
  .strictObject({
    issuer: httpUrl.describe("The IdP's issuer URL; its keys come from its discovery document."),
    client_id: z
      .string()
      .min(1)
      .describe("The CLI's client id, registered in the IdP as a public client (X5.7)."),
    client_secret: z
      .string()
      .min(1)
      .optional()
      .describe(
        "For an IdP that wants a secret even from an installed app (Google): sent to the CLI by GET /v1/auth/config, so never a confidential one.",
      ),
    audience: z
      .string()
      .min(1)
      .optional()
      .describe(
        "The ID token audience to require, specific to this deployment (X1.4); the client id when unset.",
      ),
    owner_claim: z
      .string()
      .min(1)
      .default("sub")
      .describe("The claim an owner ID is taken from (X5.8): sub, or oid on Entra, or email."),
    admin_group: z
      .string()
      .min(1)
      .optional()
      .describe("Members of this IdP group are admins (X5.3)."),
    groups_claim: z
      .string()
      .min(1)
      .default("groups")
      .describe("The ID token claim that lists the person's groups, for admin_group."),
    hosted_domains: z
      .array(z.string().min(1))
      .default([])
      .describe(
        "Google Workspace domains whose accounts may sign in (the ID token's hd claim). Required with Google's issuer: without it any Google account could.",
      ),
  })
  .describe("Sign-in through an identity provider (X5.2). Absent: no IdP.");

export const githubSection = z
  .strictObject({
    client_id: z
      .string()
      .min(1)
      .describe(
        "The client id of the GitHub OAuth app the CLI signs in with (device flow enabled).",
      ),
    client_secret: secret()
      .optional()
      .describe(
        "That app's client secret, kept on the server: with it, a sign-in must use a token issued to this app, not any token of the person's.",
      ),
    orgs: z
      .array(z.string().min(1))
      .min(1)
      .describe("GitHub organizations whose active members may sign in: the team boundary."),
    admin_team: z
      .string()
      .regex(/^[^/\s]+\/[^/\s]+$/, "org/team-slug")
      .optional()
      .describe("Members of this team (org/team-slug) are admins (X5.3)."),
    owner: z
      .enum(["login", "id"])
      .default("login")
      .describe(
        "Owner IDs (X5.8) from the GitHub login, lowercased, or the numeric user id, which survives a rename.",
      ),
    url: httpUrl
      .refine(
        (url) =>
          /^https:/.test(url) ||
          /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(url),
        "https:// (http:// only on this machine): GitHub tokens and the app's secret go there",
      )
      .default("https://github.com")
      .describe("GitHub's address: github.com, or a GitHub Enterprise Server."),
  })
  .describe("Sign-in with GitHub, for teams without an IdP. Absent: none.");

export const authSection = z
  .strictObject({
    tokens: z
      .record(z.string().min(1), secret())
      .default({})
      .describe(
        "Static tokens (X5.12): owner = token, each one everything for that owner, for single-user and development setups. 16+ characters.",
      ),
    org_key: z
      .strictObject({
        enabled: z
          .boolean()
          .default(true)
          .describe("Accept the org key: members write as the username they state (X5.12)."),
      })
      .prefault({})
      .describe("The trusted org key (X5.12)."),
    oidc: oidcSection.optional(),
    github: githubSection.optional(),
    admins: z
      .array(z.string().min(1))
      .default([])
      .describe("Emails of people who are admins with an IdP (X5.3)."),
    owner_aliases: z
      .record(z.string().min(1), z.string().min(1))
      .default({})
      .describe("Old owner ID = new owner ID, applied when reading and searching (X5.8)."),
    session_keys: z
      .record(z.string().min(1), secret())
      .default({})
      .describe(
        "Keys that sign session tokens, by key id (X5.9). Old keys stay to verify until they expire. 32+ characters each; required with auth.oidc or auth.github.",
      ),
    session_key_id: z
      .string()
      .min(1)
      .optional()
      .describe(
        "The key in session_keys that signs new session tokens; the only one when there is one.",
      ),
  })
  .prefault({})
  .describe("Who may call the server (X5).");

export type AuthSection = z.output<typeof authSection>;
export type OidcSection = z.output<typeof oidcSection>;
export type GithubSection = z.output<typeof githubSection>;
