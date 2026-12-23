import type { PageProps } from "../App";
import { ModulePlaceholder } from "../components/ui";

export function PresetsPage(_: PageProps) {
  return (
    <ModulePlaceholder
      intro="Пресеты и автоматизации будут хранить сцены (подсветка + часы + громкость) локально на вашем компьютере. Пока нет ни одного проверенного действия записи, сохранять нечего."
      needs={["Проверенные операции RGB/часов/звука", "Формат локального хранилища (файл в ~/.config/ane)", "Правила подтверждения для автоматизаций"]}
      sources={["Наработки RGB Studio и Clock Studio", "Сценарии из YAPanel Web"]}
      planned={["Сцены «Ночь», «Утро», «Фокус»", "Расписание по времени", "Импорт/экспорт пресетов в JSON"]}
    />
  );
}

export function AddonsPage(_: PageProps) {
  return (
    <ModulePlaceholder
      intro="Менеджер дополнений будет показывать установленные компоненты YAM/Entware. Установка и удаление пакетов запрещены правилами проекта до отдельного согласованного этапа."
      needs={["Read-only список пакетов Entware (opkg list-installed)", "Где YAM хранит свой реестр модулей", "Как отличать системные пакеты от дополнений"]}
      sources={["Колонка: /opt (Entware), каталог YAM", "Документация YAM", "Скрипт scripts/probe-readonly.sh"]}
      planned={["Список установленного (только чтение)", "Версии и описание", "Установка — только после явного одобрения"]}
    />
  );
}
