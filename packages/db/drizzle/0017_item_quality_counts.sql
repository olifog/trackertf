CREATE TABLE "item_quality_counts" (
	"defindex" integer NOT NULL,
	"quality" smallint NOT NULL,
	"count" integer NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "item_quality_counts_defindex_quality_pk" PRIMARY KEY("defindex","quality")
);
