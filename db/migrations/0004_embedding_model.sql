-- Con que modelo se calcularon los vectores guardados.
--
-- Dos modelos distintos pueden dar vectores del mismo largo: Postgres los
-- acepta, la busqueda anda y los resultados no significan nada. Guardar el
-- nombre permite avisar en vez de devolver basura que parece buena.

create table embedding_model (
  only_row   boolean primary key default true check (only_row),
  model      text    not null,
  dimensions int     not null
);

-- Lo indexado antes de esta migracion se hizo con el unico modelo que tuvo el
-- proyecto, asi que no hace falta volver a calcularlo.
insert into embedding_model (model, dimensions)
select 'Xenova/multilingual-e5-small', 384
 where exists (select 1 from chunks);
