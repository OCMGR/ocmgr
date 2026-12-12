-- Expand the allowed roles; existing owner/member rows remain valid.
ALTER TABLE "auth_invitation" DROP CONSTRAINT "auth_invitation_role_known";--> statement-breakpoint
ALTER TABLE "auth_member" DROP CONSTRAINT "auth_member_role_known";--> statement-breakpoint
ALTER TABLE "auth_invitation" ADD CONSTRAINT "auth_invitation_role_known" CHECK (role is null or role in ('owner', 'member', 'viewer')) NOT VALID;--> statement-breakpoint
ALTER TABLE "auth_member" ADD CONSTRAINT "auth_member_role_known" CHECK (role in ('owner', 'member', 'viewer')) NOT VALID;
--> statement-breakpoint
ALTER TABLE "auth_invitation" VALIDATE CONSTRAINT "auth_invitation_role_known";
--> statement-breakpoint
ALTER TABLE "auth_member" VALIDATE CONSTRAINT "auth_member_role_known";
