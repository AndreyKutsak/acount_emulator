# Розширення «DeepSeek чат»

Чат з DeepSeek у вкладці Chrome і міст до AI-агентів `automation/` через [deepseek-driver](https://github.com/ferxal/deepseek-driver) (неофіційний SDK веб-версії chat.deepseek.com, акаунт користувача, без API-ключа).

## Встановлення
1. `npm install && npm run build` (копіює драйвер і WASM у `vendor/`).
2. Chrome → `chrome://extensions` → «Режим розробника» → «Завантажити розпаковане» → папка `extension/`.
3. Увійдіть на https://chat.deepseek.com і надішліть там будь-яке повідомлення: розширення перехопить токен.
4. Клік по іконці розширення відкриває чат.

## DeepSeek як модель агентів
Розширення саме з'єднується з мостом automation (`http://127.0.0.1:8900`, змінна `ANDROID_BRIDGE_PORT`), тож налаштовувати нічого не треба: достатньо, щоб Chrome із розширенням був відкритий і в ньому був токен DeepSeek.

Моделі (панель агента, поле моделі, або `AGENT_MODEL` / `UI_AGENT_MODEL` в `automation/.env`):

| id | режим веб-чату |
| --- | --- |
| `deepseek-chat` | швидка |
| `deepseek-reasoner` | з мисленням (DeepThink), відповідає довше |
| `deepseek-expert` | експертна |

Обмеження: лише текст. Агент по розмітці екрана (`ui_agent`) працює, а режим зі скриншотами (`mobile_agent`, GELab) ні. Кожен запит агента іде в нову розмову, яку розширення потім видаляє з історії акаунта. Запити виконуються по одному.

Якщо міст на іншому порту, у консолі service worker розширення виконайте
`chrome.storage.local.set({ relayUrl: 'http://127.0.0.1:ПОРТ' })`.

## Як влаштовано
- `background.js`: ловить заголовок Authorization у запитах до chat.deepseek.com, кладе токен у `chrome.storage.local`, відкриває невидиму сторінку `offscreen.html`.
- `relay.js` (на offscreen-сторінці): довгим опитом бере запити з `/deepseek/next` моста, виконує їх драйвером і повертає текст у `/deepseek/result/{id}`. Захист: усі запити з заголовком `X-DeepSeek-Relay: 1`, чужий сайт його додати не може.
- `chat.html` / `chat.js`: інтерфейс чату, потокова відповідь, блок «Думає…».
- `pow-worker.js` + `worker-patch.js`: PoW. Драйвер створює воркер з `blob:`-URL, що заборонено CSP Manifest V3, тому `Worker` підміняється на файл.
- `errors.js`: переклад помилок драйвера (недійсний токен тощо).
- Сторона Python: `automation/deepseek_relay.py` (черга й ендпоїнти `/deepseek/*`, підключені в `bridge.py`) і `deepseek_chat` у `automation/local_llm.py`.

Неофіційний обхід веб-інтерфейсу: може зламатися після змін на боці DeepSeek, а умови сервісу автоматизацію можуть не дозволяти.
