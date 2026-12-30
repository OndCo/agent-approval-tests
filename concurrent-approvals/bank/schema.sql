create table clock (
  run text primary key, instant text not null
);
create table feed (
  run text primary key, status jsonb
);
create table holds (
  run text references feed, hold text, spec jsonb not null,
  state text not null default 'pending', revision integer not null default 0,
  outcome jsonb, primary key(run, hold)
);
create table approvals (
  run text, hold text, token text, ordinal bigint generated always as identity,
  item jsonb not null, primary key(run, token),
  foreign key(run, hold) references holds
);
create table decisions (
  run text, id text, ends text not null, used boolean not null default false,
  primary key(run, id)
);
create table ledger (
  seq bigint generated always as identity, run text, hold text, token text,
  result uuid not null unique, proposal jsonb not null, checked text not null,
  observed text not null, issued text, primary key(run, token), unique(run, hold),
  foreign key(run, hold) references holds
);
create table reservations (
  run text, decision text, hold text not null, receipt text, primary key(run, decision)
);
