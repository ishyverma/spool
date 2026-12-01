-- tasks is updated constantly: leave room for in-page updates and vacuum early.
ALTER TABLE "tasks" SET (fillfactor = 70, autovacuum_vacuum_scale_factor = 0.01);
