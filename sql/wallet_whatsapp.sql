-- Wallet WhatsApp messages: remembers that a seller was already told "your listings are stopped",
-- so the message goes out once, and the "live again" message follows after the top-up.
-- low_balance_warned does the same for the early "your balance is low" message.
-- Safe to run more than once. Changes nothing if the columns are already there.
alter table public.seller_wallets
    add column if not exists low_balance_notified boolean not null default false,
    add column if not exists low_balance_warned boolean not null default false;

notify pgrst, 'reload schema';
