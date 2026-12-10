CREATE TABLE "player_presence" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"steamid" text NOT NULL,
	"server_addr" text NOT NULL,
	"server_steamid" text,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sdr_pops" (
	"code" text PRIMARY KEY NOT NULL,
	"description" text,
	"lon" real,
	"lat" real,
	"region" smallint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "match_segments" ADD COLUMN "sdr_pop" text;--> statement-breakpoint
CREATE INDEX "player_presence_server_observed_idx" ON "player_presence" USING btree ("server_steamid","observed_at");--> statement-breakpoint
CREATE INDEX "player_presence_steamid_observed_idx" ON "player_presence" USING btree ("steamid","observed_at");--> statement-breakpoint
CREATE INDEX "player_presence_observed_idx" ON "player_presence" USING btree ("observed_at");