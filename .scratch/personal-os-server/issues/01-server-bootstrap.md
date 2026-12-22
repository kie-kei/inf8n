# 01: Server bootstrap

**What to build:** Владелец инициализирует пустое хранилище, запускает сервер и получает доступ к первому workspace без ручной настройки.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] CLI init создаёт SQLite WAL, стартовый workspace, глобальный admin и agent с rw только здесь, без publish. Секреты выводятся при выпуске, хранятся только хэши.
- [x] Повторный init не меняет состояние и не выдаёт секреты. Serve не инициализирует пустой каталог неявно.
- [x] Serve поддерживает временный порт; GET /health доступен без токена, API списка workspaces требует действительный Bearer.
- [x] Оба выданных токена видят начальный workspace и работают после рестарта с тем же каталогом. CLI/HTTP-тесты с реальным сервером.

## Comments

Проверено на Node.js 24.21.0: npm run typecheck и npm test (6/6). CLI и HTTP, включая одновременный init и перезапуск. Запуск описан в README.md.
