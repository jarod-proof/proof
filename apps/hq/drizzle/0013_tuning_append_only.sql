-- The history rule, at the database: an experiment's event is never updated or deleted, whoever
-- asks. Only an insert changes what an experiment's history says. (TRUNCATE is left to the
-- database owner.)
CREATE FUNCTION "hq"."experiment_events_append_only"() RETURNS trigger AS $$
BEGIN
	RAISE EXCEPTION 'hq.experiment_events is append-only: an event is never updated or deleted'
		USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "experiment_events_append_only"
	BEFORE UPDATE OR DELETE ON "hq"."experiment_events"
	FOR EACH ROW EXECUTE FUNCTION "hq"."experiment_events_append_only"();
