# Integra 3.0.0-alpha.6

Приложение для Windows 10 и 11 x64 на Rust и Tauri 2. Integra управляет профилями Zapret 1 и 2, сравнивает стратегии и показывает результаты диагностики. В проект входят настройки Roblox DNS, управление TG WS Proxy и расширение для Chrome и Edge.

## Сборка

Установите Rust stable с MSVC, Visual Studio Build Tools с компонентами C++ и Windows SDK, а также WebView2. Из корня проекта выполните в PowerShell

```powershell
cargo build --locked --release -p integra-app --features custom-protocol
```

Исполняемый файл появится в `target/release/integra-app.exe`. Для запуска Zapret нужны права администратора. Сторонние программы в репозиторий не входят.

## Расширение 2.1.1

1. Откройте `chrome://extensions` или `edge://extensions` и включите режим разработчика.
2. Нажмите «Загрузить распакованное расширение» и выберите папку `browser-extension`.
3. В Integra откройте «Расширение», включите мост и введите в расширении шестизначный код из приложения. Если порт отличается от 8765, укажите его в настройках подключения.

## Проверки

Для тестов интерфейса и расширения нужен Node.js 22 или новее. Для полного прогона на Windows установите также Chrome или Edge и выполните `./check-windows.ps1`. Ключ `-TestsOnly` пропускает сборку релиза.

Для автономных тестов JavaScript выполните

```sh
node --test tests/ui/offline.mjs tests/extension/bridge.mjs
```

## Лицензия

[Apache License 2.0](LICENSE). Шрифт Nunito распространяется по [SIL Open Font License](crates/app/ui/fonts/OFL.txt).
