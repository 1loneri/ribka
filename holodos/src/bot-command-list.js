export const botCommands=[
 {command:'!холодос',description:'Открыть Холодос и посмотреть результат.',example:'!холодос',access:'Раз в 2 минуты. Во время стрима — всем; вне эфира — администраторам.'},
 {command:'!баланс',description:'Узнать свой баланс W-монет или баланс другого игрока.',example:'!баланс или !баланс @игрок',access:'Все пользователи.'},
 {command:'!дать',description:'Перевести W-монеты другому игроку со своего баланса.',example:'!дать @игрок 100',access:'Только lick0ver и war1ouss.'},
 {command:'!топмонет',description:'Показать 5 игроков с самым большим балансом W.',example:'!топмонет',access:'Все пользователи.'},
 {command:'!статмонет',description:'Посмотреть свои открытия, выигрыши, джекпоты и баланс.',example:'!статмонет',access:'Все пользователи.'},
 {command:'!рехаб',description:'Поставить свои входящие и исходящие дуэли на случайную паузу от 10 до 60 минут.',example:'!рехаб',access:'Все пользователи.'},
 {command:'!чмок',description:'Передать игроку чмок и 5 W со своего баланса. Без ника бот отвечает чмоком.',example:'!чмок @игрок',access:'Все пользователи.'},
 {command:'!анрехаб',description:'Снять свой рехаб после таймера. Администраторы могут снять рехаб сразу.',example:'!анрехаб или !анрехаб @игрок',access:'Свой рехаб — всем. Чужой — администраторам.'},
 {command:'!кейсы',description:'Получить ссылку на страницу кейсов.',example:'!кейсы',access:'Все пользователи.'},
 {command:'!магазин',description:'Посмотреть ассортимент и цены магазина VP.',example:'!магазин',access:'Все пользователи.'},
 {command:'!купить',description:'Создать заявку на ручную выдачу VP за W-монеты.',example:'!купить 240',access:'Доступны 240, 475 и 1000 VP. Можно дописать VP после числа.'},
 {command:'!заказ',description:'Посмотреть статус своего последнего заказа.',example:'!заказ',access:'Все пользователи.'},
 {command:'!заказы',description:'Альтернативная запись команды !заказ.',example:'!заказы',access:'Все пользователи; показывает последний заказ.'},
 {command:'!дуэль',description:'Вызвать игрока на дуэль с указанной ставкой W.',example:'!дуэль @player 100',access:'Нужны ник и целое число W. Дуэли должны быть включены.',duel:true},
 {command:'!закрыть',description:'Закрыть входящие вызовы игроку и отменить ожидающие входящие дуэли.',example:'!закрыть @игрок',access:'Только lick0ver и war1ouss.'},
 {command:'!открыто',description:'Снова разрешить входящие вызовы игроку.',example:'!открыто @игрок',access:'Только lick0ver и war1ouss.'},
 {command:'!принять',description:'Принять адресованный тебе вызов на дуэль.',example:'!принять',access:'Только получатель активного вызова; ответить нужно за 60 секунд.',duel:true},
 {command:'!отказ',description:'Отклонить адресованный тебе вызов на дуэль.',example:'!отказ',access:'Только получатель активного вызова.',duel:true}
];
export function renderBotCommands(escape,duelsEnabled){
 return '<section class="admin-panel" id="bot-commands"><h2>Команды бота</h2><p class="admin-note">Все действующие команды Twitch-бота. Команды не засчитываются в статистику сообщений.</p><div class="admin-command-table"><table><thead><tr><th>Команда</th><th>Что делает</th><th>Пример</th><th>Условия</th></tr></thead><tbody>'+botCommands.map(c=>'<tr><td><code>'+escape(c.command)+'</code></td><td>'+escape(c.description)+'</td><td><code>'+escape(c.example)+'</code></td><td>'+escape(c.duel&&!duelsEnabled?'Сейчас дуэли выключены. '+c.access:c.access)+'</td></tr>').join('')+'</tbody></table></div></section>';
}
