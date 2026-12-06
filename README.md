# xDrip CGM — Nightscout backend

Aplikacja korzysta z istniejącego Nightscout przez REST API. Nightscout / MongoDB jest jedynym źródłem danych dla glukozy i terapii; projekt nie tworzy własnej bazy ani lokalnego magazynu wpisów.

## Konfiguracja

Skopiuj `.env.example` do `.env` i ustaw:

- `NIGHTSCOUT_URL` — URL Nightscout, bez końcowego ukośnika
- `API_SECRET` — ten sam API_SECRET ustawiony w Nightscout
- `PORT` — port backendu (domyślnie 3050)

Backend wysyła SHA-1 API_SECRET w nagłówku `api-secret`.

## Endpointy

- `GET /health` — sprawdza połączenie z Nightscout
- `GET /dane/api/data?hours=72` — dane CGM i terapie z NS
- `GET /dane/api/history?days=7` — historia i dzienne agregaty
- `GET /dane/api/stats?days=14` — statystyki z wybranego okresu
- `GET /dane/api/treemap` — terapie/insulina z NS
- `POST /dane/api/treatments` — dodaje terapię do NS

Zakres danych: maksymalnie 90 dni historii i 2160 godzin w endpointcie danych.

## Bezpieczeństwo i integralność

- Odczyty i terapie są pobierane bezpośrednio z Nightscout.
- Ręczne wpisy wysłane z aplikacji są zapisywane w Nightscout.
- Usuwanie wpisów z poziomu tej aplikacji jest wyłączone, aby nie usuwać przypadkowo danych z głównej bazy.
- Backend nasłuchuje na `127.0.0.1`; wystawiaj go przez kontrolowany reverse proxy/tunel.
