# inf8n · Команды администратора

Первые три блока создают рабочее пространство `research` и агента `analyst`, который может читать и менять файлы только в нём. Нужны запущенный inf8n, Bash и curl 7.76+. Команды одинаковы для Docker и локального запуска.

## 1. Подключиться

Выполните один раз в текущем окне Bash. Если запускаете команды не на хосте inf8n, замените адрес на свой HTTPS-домен без `/` в конце. Введите `adminToken` из `init` по запросу, а не в тексте команды.

```bash
INF8N_URL=http://127.0.0.1:8787
read -rs -p 'adminToken: ' INF8N_ADMIN; echo
api() {
  curl -sS --fail-with-body -w '\n' -H @- -H 'Content-Type: application/json' \
    "$INF8N_URL/api/$1" "${@:2}" <<< "Authorization: Bearer $INF8N_ADMIN"
}
api me
```

Проверьте, что в ответе `role` равна `admin`. Остальные блоки используют функцию `api` из этого окна.

## 2. Создать рабочее пространство

```bash
api workspaces -d '{"name":"research"}'
api workspaces
```

`default` уже существует после `init`. Создание нового пространства не даёт существующим агентам автоматического доступа к нему.

## 3. Создать агента с правом записи

```bash
api tokens -d '{
  "name":"analyst",
  "role":"agent",
  "grants":[{"workspace":"research","access":"rw"}]
}'
```

**Сразу сохраните поле `token` из ответа.** Оно показывается один раз. Передайте агенту только этот токен, не `adminToken`. В Code Mode команда `return sdk.whoami()` должна вернуть `{"name":"analyst","role":"agent"}`.

## Другие варианты доступа

Каждый пример выпускает **новый** токен. Имя уникально на всём сервере, даже после отзыва. Допустимы 1–64 символа: `a–z`, `0–9`, `-`, `_`.

### Агент пишет в research, но только читает default

```bash
api tokens -d '{
  "name":"editor",
  "role":"agent",
  "grants":[
    {"workspace":"research","access":"rw"},
    {"workspace":"default","access":"ro"}
  ]
}'
```

### Читатель без права записи

```bash
api tokens -d '{"name":"observer","role":"reader","grants":[{"workspace":"research","access":"ro"}]}'
```

### Агент с правом публикации по ссылке

Обычный `rw` не даёт права публикации. Добавляйте `publish` только если агенту можно создавать публичные ссылки.

```bash
api tokens -d '{"name":"publisher","role":"agent","grants":[{"workspace":"research","access":"rw","publish":true}]}'
```

## Посмотреть доступ и отозвать токен

```bash
api tokens
api 'tree?workspace=research'
api 'history?limit=10'
```

Первая команда показывает активные токены с именами, числовыми `id` и правами, но без секретов. Вторая — файлы и авторов их версий, третья — последние ревизии по всем доступным пространствам.

Для отзыва сверьте имя и `id` в списке. Введите **числовой ID**, не секретный токен. Отзыв необратим, не стирает авторство и не отключает уже опубликованные ссылки.

```bash
read -rp 'ID токена для отзыва: ' TOKEN_ID
if [[ $TOKEN_ID =~ ^[1-9][0-9]*$ ]]; then
  api "tokens?id=$TOKEN_ID" -X DELETE
fi
api tokens
```

Чтобы изменить права агента, выпустите токен с новым именем и нужными правами, переключите агента на него и отзовите старый. Это будет новый автор.

## Завершить работу

```bash
unset INF8N_ADMIN INF8N_URL TOKEN_ID
unset -f api
```
