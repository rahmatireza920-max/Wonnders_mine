-- Wonnders Mine: safe to run more than once
create table if not exists users (
  tg_id bigint primary key,
  username text,
  first_name text,
  balance bigint not null default 0,
  last_claim timestamptz not null default now(),
  streak int not null default 0,
  last_checkin date,
  spins int not null default 3,
  referred_by bigint,
  friends_count int not null default 0,
  v int not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists completed_tasks (
  tg_id bigint not null references users(tg_id) on delete cascade,
  task_id text not null,
  created_at timestamptz not null default now(),
  primary key (tg_id, task_id)
);

create index if not exists users_balance_idx on users (balance desc);

-- The API uses the service key; block all direct public access
alter table users enable row level security;
alter table completed_tasks enable row level security;
