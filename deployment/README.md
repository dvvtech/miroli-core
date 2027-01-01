# Постоянная установка Miroli Core (MC-003J5B)

Инфраструктура постоянной установки на Raspberry Pi: системная служба
Backend, публикация дополнительного mDNS-имени панели, пользовательская
служба Display с Chromium Kiosk, комплект поставки, установка,
обновление и откат.

Полная эксплуатационная документация — в
[`docs/deployment/README.md`](../docs/deployment/README.md). Этот каталог
содержит исполняемые артефакты:

- `systemd/miroli-core.service` — Backend (`miroli-core`);
- `systemd/miroli-mdns.service` — необязательная публикация mDNS;
- `systemd/user/miroli-display.service` — Display (пользовательская служба);
- `chromium/display-start.sh` — ожидание Wayland/Backend, подготовка
  профиля Chromium и запуск Chromium;
- `env/miroli-core.env.example` — образец `/etc/miroli/core.env`;
- `scripts/` — preflight, установка нового устройства, перенос пилота,
  обновление, откат, проверка, установка Display, подготовка профиля
  Chromium (`prepare-display-profile.py`, устанавливается рядом с
  пользовательским `display-start.sh`).

Комплект поставки собирается на рабочей станции:

```sh
npm run build
npm run release:package -- --out <каталог>   # по HEAD git
```

Фактическая установка на устройство в MC-003J5B не выполнялась; план
реальной проверки — MC-003J5C (см. эксплуатационную документацию).
