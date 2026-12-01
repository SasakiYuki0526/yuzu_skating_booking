// app.js - 完整最終整合版（含完整區間不開放時段、團體課、姓名隱私遮罩、薪資CSV匯出、學員上課紀錄自動同步、5分鐘閒置逾時登出、跨天日程自選顏色與外框置中單行省略）
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import { 
    getFirestore, 
    collection, 
    addDoc, 
    updateDoc, 
    deleteDoc, 
    doc, 
    onSnapshot, 
    writeBatch,
    query,
    where,
    getDocs
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

// ==========================================
// 1. Firebase 初始化
// ==========================================
const firebaseConfig = {
    apiKey: "AIzaSyBCqdRd1sbSY7o44d_PhvYQUfGZVZg9Tkw",
    authDomain: "skating-class.firebaseapp.com",
    projectId: "skating-class",
    storageBucket: "skating-class.firebasestorage.app",
    messagingSenderId: "215138000944",
    appId: "1:215138000944:web:39a961b1d217e5d2afcdf5",
    measurementId: "G-2TZTT70B6C"
};

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);

// ==========================================
// 2. 全域狀態管理與輔助函式
// ==========================================
const IDLE_TIMEOUT_MS = 5 * 60 * 1000; // 5 分鐘逾時登出
const ADMIN_AUTH_KEY = 'skatingAdminAuth';
const ADMIN_LAST_ACTIVE_KEY = 'skatingAdminLastActive';

let allScheduleData = {};
let fullBookingDates = new Set();
let allCalendarEvents = [];
let isAdmin = false;
let currentBookingSlotId = null;

// 使用本地時間初始化預設選取日期，避免跨日誤差
const todayObj = new Date();
let selectedDate = `${todayObj.getFullYear()}-${String(todayObj.getMonth() + 1).padStart(2, '0')}-${String(todayObj.getDate()).padStart(2, '0')}`;

/**
 * 姓名隱私遮罩函式 (ex. 琳小清 -> 琳＊清，支援多人以頓號隔開)
 */
function maskName(nameStr) {
    if (!nameStr) return '';
    return nameStr.split('、').map(singleName => {
        const name = singleName.trim();
        if (name.length <= 1) return name;
        if (name.length === 2) {
            return name[0] + '＊';
        }
        const first = name[0];
        const last = name[name.length - 1];
        const stars = '＊'.repeat(name.length - 2);
        return first + stars + last;
    }).join('、');
}

function timeToMinutes(timeStr) {
    if (!timeStr || !timeStr.includes(':')) return 0;
    const [h, m] = timeStr.split(':').map(Number);
    return h * 60 + m;
}

function minutesToTimeString(minutes) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function addDaysToDateString(dateStr, daysToAdd) {
    if (!dateStr) return '';
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    dt.setDate(dt.getDate() + daysToAdd);
    const ny = dt.getFullYear();
    const nm = String(dt.getMonth() + 1).padStart(2, '0');
    const nd = String(dt.getDate()).padStart(2, '0');
    return `${ny}-${nm}-${nd}`;
}

// ==========================================
// 3. DOM 載入與初始化
// ==========================================
document.addEventListener('DOMContentLoaded', () => {
    const calendarEl = document.getElementById('mini-calendar');
    const adminToggleBtn = document.getElementById('admin-toggle-btn');
    const adminPanel = document.getElementById('admin-panel');
    const addSlotForm = document.getElementById('add-slot-form');
    const inputDate = document.getElementById('input-date');
    const startTimeInput = document.getElementById('input-start-time');
    const endTimeInput = document.getElementById('input-end-time');
    const repeatWeeklyBtn = document.getElementById('batch-repeat-weekly-btn');
    const setFullBookingBtn = document.getElementById('set-full-booking-btn');

    // 右下角浮動按鈕
    const floatingProductsBtn = document.getElementById('floating-products-btn');
    const floatingStudentsBtn = document.getElementById('floating-students-btn');

    // 自動在管理者面板注入「指定時段不開放」按鈕
    let setPartialBlockBtn = document.getElementById('set-partial-block-btn');
    if (!setPartialBlockBtn && addSlotForm) {
        setPartialBlockBtn = document.createElement('button');
        setPartialBlockBtn.id = 'set-partial-block-btn';
        setPartialBlockBtn.type = 'button';
        setPartialBlockBtn.className = 'submit-btn';
        setPartialBlockBtn.style.cssText = 'background: #dd6b20; margin-top: 8px; width: 100%;';
        setPartialBlockBtn.textContent = '🔒 設定指定時段不開放 (完整區間不切分)';
        addSlotForm.appendChild(setPartialBlockBtn);
    }

    // 訪客預約彈窗 DOM
    const bookingModal = document.getElementById('booking-modal');
    const bookingForm = document.getElementById('booking-form');
    const modalSlotInfo = document.getElementById('modal-slot-info');
    const modalCancelBtn = document.getElementById('modal-cancel-btn');
    const originalStudentNameInput = document.getElementById('booking-student-name');
    const bookingTypeSelect = document.getElementById('booking-type');

    // 管理者檢視預約浮動頁面 DOM
    const adminBookingModal = document.getElementById('admin-booking-modal');
    const adminModalSlotInfo = document.getElementById('admin-modal-slot-info');
    const adminBookingList = document.getElementById('admin-booking-list');
    const adminModalCloseBtn = document.getElementById('admin-modal-close-btn');

    // ==========================================
    // 管理者登入狀態與 5 分鐘閒置逾時登出模組
    // ==========================================
    let idleTimerId = null;

    function clearIdleTimer() {
        if (idleTimerId) {
            clearTimeout(idleTimerId);
            idleTimerId = null;
        }
    }

    function handleIdleTimeout() {
        if (!isAdmin) return;
        applyAdminState(false, true, false);
        alert("您已閒置超過 5 分鐘，系統已自動登出管理員模式。");
    }

    function resetIdleTimer() {
        clearIdleTimer();
        if (!isAdmin) return;
        sessionStorage.setItem(ADMIN_LAST_ACTIVE_KEY, String(Date.now()));
        idleTimerId = setTimeout(handleIdleTimeout, IDLE_TIMEOUT_MS);
    }

    function applyAdminState(loggedIn, shouldRender = true, updateActivity = true) {
        isAdmin = Boolean(loggedIn);

        if (isAdmin) {
            sessionStorage.setItem(ADMIN_AUTH_KEY, 'true');
            if (updateActivity) {
                sessionStorage.setItem(ADMIN_LAST_ACTIVE_KEY, String(Date.now()));
            }
            resetIdleTimer();

            if (adminToggleBtn) {
                adminToggleBtn.textContent = "🔓 管理者已登入";
                adminToggleBtn.classList.add('unlocked');
            }
            if (adminPanel) adminPanel.classList.remove('hidden');
            document.body.classList.add('admin-mode');
            if (floatingProductsBtn) floatingProductsBtn.classList.remove('hidden');
            if (floatingStudentsBtn) floatingStudentsBtn.classList.remove('hidden');
        } else {
            clearIdleTimer();
            sessionStorage.setItem(ADMIN_AUTH_KEY, 'false');
            sessionStorage.removeItem(ADMIN_LAST_ACTIVE_KEY);

            if (adminToggleBtn) {
                adminToggleBtn.textContent = "🔒 管理員登入";
                adminToggleBtn.classList.remove('unlocked');
            }
            if (adminPanel) adminPanel.classList.add('hidden');
            document.body.classList.remove('admin-mode');
            if (floatingProductsBtn) floatingProductsBtn.classList.add('hidden');
            if (floatingStudentsBtn) floatingStudentsBtn.classList.add('hidden');
        }

        if (shouldRender) {
            renderRightSlots(selectedDate);
        }
    }

    ['pointerdown', 'keydown', 'scroll', 'touchstart', 'wheel'].forEach(evtName => {
        window.addEventListener(evtName, () => {
            if (isAdmin) {
                resetIdleTimer();
            }
        }, { passive: true });
    });

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && isAdmin) {
            const lastActive = Number(sessionStorage.getItem(ADMIN_LAST_ACTIVE_KEY) || '0');
            if (lastActive && (Date.now() - lastActive) >= IDLE_TIMEOUT_MS) {
                handleIdleTimeout();
            } else {
                resetIdleTimer();
            }
        }
    });

    if (floatingProductsBtn) {
        floatingProductsBtn.addEventListener('click', () => {
            if (!isAdmin) {
                alert("請先登入管理員！");
                return;
            }
            sessionStorage.setItem(ADMIN_LAST_ACTIVE_KEY, String(Date.now()));
            window.location.href = 'products.html';
        });
    }

    if (floatingStudentsBtn) {
        floatingStudentsBtn.addEventListener('click', () => {
            if (!isAdmin) {
                alert("請先登入管理員！");
                return;
            }
            sessionStorage.setItem(ADMIN_LAST_ACTIVE_KEY, String(Date.now()));
            window.location.href = 'students.html';
        });
    }

    const adminLogoutBtn = document.getElementById('admin-logout-btn');
    if (adminLogoutBtn) {
        adminLogoutBtn.addEventListener('click', () => {
            applyAdminState(false, true, false);
        });
    }

    // ==========================================
    // 自動擴充下拉選單：加入「團體課」、「團體體驗課」
    // ==========================================
    if (bookingTypeSelect) {
        const extraOptions = ['團體課', '團體體驗課'];
        const existingValues = Array.from(bookingTypeSelect.options).map(opt => opt.value);
        extraOptions.forEach(optText => {
            if (!existingValues.includes(optText)) {
                const opt = document.createElement('option');
                opt.value = optText;
                opt.textContent = optText;
                bookingTypeSelect.appendChild(opt);
            }
        });
    }

    // ==========================================
    // 動態多學生姓名欄位初始化
    // ==========================================
    let studentInputsContainer = document.getElementById('dynamic-student-inputs');
    if (!studentInputsContainer && originalStudentNameInput) {
        studentInputsContainer = document.createElement('div');
        studentInputsContainer.id = 'dynamic-student-inputs';
        studentInputsContainer.style.cssText = 'display: flex; flex-direction: column; gap: 8px; margin-top: 6px;';
        originalStudentNameInput.parentNode.insertBefore(studentInputsContainer, originalStudentNameInput);
        originalStudentNameInput.remove();
    }

    function createSingleNameInput(index, isRequired, totalCount) {
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'booking-student-name-item';
        input.required = isRequired;
        if (totalCount === 1) {
            input.placeholder = '請輸入學員姓名';
        } else if (isRequired) {
            input.placeholder = `請輸入第 ${index} 位學員姓名 (必填)`;
        } else {
            input.placeholder = `請輸入第 ${index} 位學員姓名 (選填)`;
        }
        input.style.cssText = 'width: 100%; padding: 8px 10px; border: 1px solid #cbd5e0; border-radius: 6px; font-size: 0.95rem; box-sizing: border-box;';
        return input;
    }

    function renderStudentNameInputs(lessonTypeStr) {
        if (!studentInputsContainer) return;
        studentInputsContainer.innerHTML = '';

        const typeStr = String(lessonTypeStr);
        const isGroupClass = typeStr.includes('團體');

        if (isGroupClass) {
            const baseCount = 4;
            const listWrapper = document.createElement('div');
            listWrapper.id = 'group-student-list';
            listWrapper.style.cssText = 'display: flex; flex-direction: column; gap: 8px; max-height: 220px; overflow-y: auto; padding-right: 2px;';

            for (let i = 1; i <= baseCount; i++) {
                listWrapper.appendChild(createSingleNameInput(i, true, baseCount));
            }
            studentInputsContainer.appendChild(listWrapper);

            const addMoreBtn = document.createElement('button');
            addMoreBtn.type = 'button';
            addMoreBtn.textContent = '＋ 增加學員欄位';
            addMoreBtn.style.cssText = 'align-self: flex-start; background: #edf2f7; color: #2d3748; border: 1px dashed #a0aec0; padding: 6px 12px; border-radius: 6px; font-size: 0.85rem; cursor: pointer; font-weight: 500; margin-top: 2px;';
            addMoreBtn.addEventListener('click', () => {
                const currentCount = listWrapper.querySelectorAll('.booking-student-name-item').length;
                const nextIndex = currentCount + 1;
                const newInput = createSingleNameInput(nextIndex, false, nextIndex);
                listWrapper.appendChild(newInput);
                newInput.focus();
                listWrapper.scrollTop = listWrapper.scrollHeight;
            });
            studentInputsContainer.appendChild(addMoreBtn);
        } else {
            const match = typeStr.match(/1v(\d+)/i);
            const count = match ? Math.max(1, parseInt(match[1], 10)) : 1;

            for (let i = 1; i <= count; i++) {
                studentInputsContainer.appendChild(createSingleNameInput(i, true, count));
            }
        }
    }

    if (bookingTypeSelect) {
        bookingTypeSelect.addEventListener('change', (e) => {
            renderStudentNameInputs(e.target.value);
        });
        renderStudentNameInputs(bookingTypeSelect.value);
    } else {
        renderStudentNameInputs('1v1');
    }

    if (inputDate) {
        inputDate.value = selectedDate;
    }

    // 初始化 FullCalendar 迷你月曆（跨天日程改為外框＋文字置中＋單行不換行＋超出顯示省略號）
    const calendar = new FullCalendar.Calendar(calendarEl, {
        initialView: 'dayGridMonth',
        headerToolbar: {
            left: 'prev',
            center: 'title',
            right: 'next'
        },
        height: 'auto',
        selectable: true,
        dateClick: function(info) {
            selectedDate = info.dateStr;
            if (inputDate) inputDate.value = selectedDate;
            renderRightSlots(selectedDate);

            // 長條版型（螢幕寬度 <= 768px）時，自動平滑滑動到右側時段區塊
            if (window.innerWidth <= 768) {
                const slotsSection = document.querySelector('.slots-main');
                if (slotsSection) {
                    slotsSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }
            }
        },
        dayCellDidMount: function(info) {
            const d = info.date;
            const year = d.getFullYear();
            const month = String(d.getMonth() + 1).padStart(2, '0');
            const day = String(d.getDate()).padStart(2, '0');
            const dateStr = `${year}-${month}-${day}`;
            
            renderCellDots(info.el, dateStr);
        },
        eventContent: function(arg) {
            const isNarrow = window.innerWidth <= 768;
            const wrapper = document.createElement('div');
            wrapper.className = 'custom-event-single-line';
            wrapper.style.cssText = [
                'display: flex',
                'align-items: center',
                'justify-content: center',
                'width: 100%',
                'max-width: 100%',
                'min-width: 0',
                'text-align: center',
                `font-size: ${isNarrow ? '0.74rem' : '0.8rem'}`,
                'line-height: 1.3',
                'padding: 1px 6px',
                'box-sizing: border-box',
                'overflow: hidden',
                'white-space: nowrap',
                'text-overflow: ellipsis'
            ].join(';');

            wrapper.textContent = arg.event.title || '';
            return { domNodes: [wrapper] };
        },
        eventDidMount: function(info) {
            if (info.event.classNames.includes('custom-outline-event')) {
                const c = info.event.extendedProps.outlineColor || info.event.borderColor || '#3182ce';
                info.el.style.setProperty('background-color', '#ffffff', 'important');
                info.el.style.setProperty('border-width', '1.5px', 'important');
                info.el.style.setProperty('border-style', 'solid', 'important');
                info.el.style.setProperty('border-color', c, 'important');
                info.el.style.setProperty('border-radius', '6px', 'important');
                info.el.style.setProperty('color', c, 'important');
                info.el.style.setProperty('font-weight', '600', 'important');
                info.el.style.setProperty('max-width', '100%', 'important');
                info.el.style.setProperty('min-width', '0', 'important');
                info.el.style.setProperty('overflow', 'hidden', 'important');
                info.el.style.setProperty('white-space', 'nowrap', 'important');
                info.el.style.setProperty('text-overflow', 'ellipsis', 'important');
                info.el.style.setProperty('box-sizing', 'border-box', 'important');

                const mainEl = info.el.querySelector('.fc-event-main');
                if (mainEl) {
                    mainEl.style.display = 'flex';
                    mainEl.style.alignItems = 'center';
                    mainEl.style.justifyContent = 'center';
                    mainEl.style.width = '100%';
                    mainEl.style.maxWidth = '100%';
                    mainEl.style.minWidth = '0';
                    mainEl.style.textAlign = 'center';
                    mainEl.style.overflow = 'hidden';
                    mainEl.style.whiteSpace = 'nowrap';
                    mainEl.style.textOverflow = 'ellipsis';
                }
            }
        }
    });

    calendar.render();

    // ==========================================
    // 跨天日程設定（支援自選顏色、外框置中單行省略、不超格）與 FullCalendar 連動
    // ==========================================
    let calendarEventSource = null;
    const presetColors = [
        { label: '海洋藍', value: '#3182ce' },
        { label: '珊瑚橘', value: '#dd6b20' },
        { label: '草木綠', value: '#2f855a' },
        { label: '紫羅蘭', value: '#6b46c1' },
        { label: '莓果紅', value: '#c53030' },
        { label: '石板灰', value: '#4a5568' }
    ];

    let multiDaySection = document.getElementById('multi-day-event-section');
    if (!multiDaySection && adminPanel) {
        multiDaySection = document.createElement('div');
        multiDaySection.id = 'multi-day-event-section';
        multiDaySection.style.cssText = 'margin-top: 16px; padding-top: 14px; border-top: 1px dashed #cbd5e0;';
        multiDaySection.innerHTML = `
            <h4 style="margin: 0 0 8px 0; font-size: 0.95rem; color: #2d3748;">🗓️ 跨天日程設定（如出國、賽事）</h4>
            <div id="multi-day-event-form" style="display: flex; flex-direction: column; gap: 8px;">
                <input type="text" id="event-title-input" placeholder="日程名稱（例：12/7-10 出國）" style="width: 100%; padding: 7px 10px; border: 1px solid #cbd5e0; border-radius: 6px; font-size: 0.9rem; box-sizing: border-box;">
                <div style="display: flex; gap: 8px; align-items: center;">
                    <label style="font-size: 0.82rem; color: #4a5568; flex: 1;">
                        開始日：
                        <input type="date" id="event-start-date" style="width: 100%; padding: 6px; border: 1px solid #cbd5e0; border-radius: 6px; box-sizing: border-box;">
                    </label>
                    <label style="font-size: 0.82rem; color: #4a5568; flex: 1;">
                        結束日：
                        <input type="date" id="event-end-date" style="width: 100%; padding: 6px; border: 1px solid #cbd5e0; border-radius: 6px; box-sizing: border-box;">
                    </label>
                </div>
                <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;">
                    <div style="display: flex; align-items: center; gap: 6px;">
                        <span style="font-size: 0.82rem; color: #4a5568;">外框顏色：</span>
                        <input type="color" id="event-color-picker" value="#3182ce" style="width: 34px; height: 28px; padding: 0; border: 1px solid #cbd5e0; border-radius: 4px; cursor: pointer; background: #fff;">
                    </div>
                    <div id="event-color-swatches" style="display: flex; gap: 5px; align-items: center;">
                        ${presetColors.map(c => `<button type="button" class="event-color-swatch" data-color="${c.value}" title="${c.label}" style="width: 18px; height: 18px; border-radius: 50%; border: 2px solid #fff; box-shadow: 0 0 0 1px #cbd5e0; background: ${c.value}; cursor: pointer; padding: 0;"></button>`).join('')}
                    </div>
                </div>
                <button type="button" id="add-multi-day-event-btn" class="submit-btn" style="background: #3182ce; width: 100%;">＋ 新增跨天日程</button>
            </div>
            <div id="multi-day-event-list" style="margin-top: 10px; display: flex; flex-direction: column; gap: 6px; max-height: 160px; overflow-y: auto;"></div>
        `;
        adminPanel.appendChild(multiDaySection);
    }

    const eventTitleInput = document.getElementById('event-title-input');
    const eventStartInput = document.getElementById('event-start-date');
    const eventEndInput = document.getElementById('event-end-date');
    const eventColorPicker = document.getElementById('event-color-picker');
    const addMultiDayEventBtn = document.getElementById('add-multi-day-event-btn');
    const multiDayEventListEl = document.getElementById('multi-day-event-list');

    if (eventStartInput && !eventStartInput.value) eventStartInput.value = selectedDate;
    if (eventEndInput && !eventEndInput.value) eventEndInput.value = selectedDate;

    multiDaySection?.querySelectorAll('.event-color-swatch').forEach(swatch => {
        swatch.addEventListener('click', () => {
            const chosen = swatch.getAttribute('data-color');
            if (eventColorPicker && chosen) {
                eventColorPicker.value = chosen;
            }
        });
    });

    function syncFullCalendarEvents() {
        const fcEvents = allCalendarEvents.map(ev => {
            const color = ev.color || '#3182ce';
            return {
                id: ev.id,
                title: ev.title,
                start: ev.startDate,
                end: addDaysToDateString(ev.endDate, 1),
                allDay: true,
                classNames: ['custom-outline-event'],
                backgroundColor: '#ffffff',
                borderColor: color,
                textColor: color,
                extendedProps: {
                    outlineColor: color
                }
            };
        });

        if (calendarEventSource) {
            calendarEventSource.remove();
            calendarEventSource = null;
        }
        calendarEventSource = calendar.addEventSource(fcEvents);
    }

    function renderAdminMultiDayList() {
        if (!multiDayEventListEl) return;
        multiDayEventListEl.innerHTML = '';

        if (allCalendarEvents.length === 0) {
            multiDayEventListEl.innerHTML = `<p style="font-size: 0.8rem; color: #718096; margin: 0;">尚無跨天日程</p>`;
            return;
        }

        const sorted = [...allCalendarEvents].sort((a, b) => a.startDate.localeCompare(b.startDate));
        sorted.forEach(ev => {
            const color = ev.color || '#3182ce';
            const row = document.createElement('div');
            row.style.cssText = `display: flex; justify-content: space-between; align-items: center; background: #f7fafc; padding: 6px 10px; border-radius: 6px; font-size: 0.82rem; border-left: 4px solid ${color};`;
            row.innerHTML = `
                <div>
                    <span style="display:inline-block; width:9px; height:9px; border-radius:50%; background:${color}; margin-right:5px;"></span>
                    <strong>${ev.title}</strong>
                    <span style="color: #718096; margin-left: 6px;">(${ev.startDate} ~ ${ev.endDate})</span>
                </div>
                <button type="button" class="del-multi-event-btn" data-id="${ev.id}" style="background: #fed7d7; color: #c53030; border: none; border-radius: 4px; padding: 2px 8px; cursor: pointer; font-size: 0.78rem;">刪除</button>
            `;
            multiDayEventListEl.appendChild(row);
        });

        multiDayEventListEl.querySelectorAll('.del-multi-event-btn').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                const id = e.target.getAttribute('data-id');
                if (confirm("確定要刪除這筆跨天日程嗎？")) {
                    try {
                        await deleteDoc(doc(db, "calendarEvents", id));
                    } catch (err) {
                        console.error("刪除跨天日程失敗：", err);
                    }
                }
            });
        });
    }

    if (addMultiDayEventBtn) {
        addMultiDayEventBtn.addEventListener('click', async () => {
            const title = (eventTitleInput?.value || "").trim();
            const startDate = eventStartInput?.value || "";
            const endDate = eventEndInput?.value || "";
            const color = eventColorPicker?.value || "#3182ce";

            if (!title) {
                alert("請輸入日程名稱（例如：12/7-10 出國）！");
                return;
            }
            if (!startDate || !endDate) {
                alert("請選擇開始日期與結束日期！");
                return;
            }
            if (endDate < startDate) {
                alert("結束日期不能早於開始日期！");
                return;
            }

            try {
                await addDoc(collection(db, "calendarEvents"), {
                    title,
                    startDate,
                    endDate,
                    color,
                    createdAt: new Date().toISOString()
                });
                if (eventTitleInput) eventTitleInput.value = "";
                alert(`已新增跨天日程：${title}（${startDate} ~ ${endDate}）`);
            } catch (err) {
                console.error("新增跨天日程失敗：", err);
                alert("新增跨天日程失敗，請檢查主控台。");
            }
        });
    }

    // 還原先前同分頁已驗證的管理員狀態（若已逾時 5 分鐘則自動登出）
    if (sessionStorage.getItem(ADMIN_AUTH_KEY) === 'true') {
        const lastActive = Number(sessionStorage.getItem(ADMIN_LAST_ACTIVE_KEY) || '0');
        if (lastActive && (Date.now() - lastActive) >= IDLE_TIMEOUT_MS) {
            applyAdminState(false, false, false);
        } else {
            applyAdminState(true, false, true);
        }
    }
    renderRightSlots(selectedDate);

    function renderCellDots(cellEl, dateStr) {
        const frameEl = cellEl.querySelector('.fc-daygrid-day-frame');
        if (!frameEl) return;

        const oldContainer = frameEl.querySelector('.dots-container');
        if (oldContainer) oldContainer.remove();

        const isFullBooked = fullBookingDates.has(dateStr);
        const daySlots = allScheduleData[dateStr] || [];

        if (!isFullBooked && daySlots.length === 0) return;

        const dotsContainer = document.createElement('div');
        dotsContainer.className = 'dots-container';

        const dot = document.createElement('span');
        if (isFullBooked) {
            dot.className = 'dot-full-booked';
            dot.title = '全天包場';
        } else {
            const hasAvailable = daySlots.some(s => s.isAvailable);
            dot.className = hasAvailable ? 'dot-available' : 'dot-booked';
            dot.title = hasAvailable ? '有可預約時段' : '已額滿';
        }

        dotsContainer.appendChild(dot);
        frameEl.appendChild(dotsContainer);
    }

    function refreshAllDots() {
        const dayCells = document.querySelectorAll('.fc-daygrid-day');
        dayCells.forEach(cell => {
            const dateStr = cell.getAttribute('data-date');
            if (dateStr) renderCellDots(cell, dateStr);
        });
    }

    // ==========================================
    // 右側時段狀況渲染
    // ==========================================
    function renderRightSlots(dateStr) {
        const titleEl = document.getElementById('selected-date-title');
        const container = document.getElementById('slots-container');
        
        if (titleEl) titleEl.textContent = `${dateStr} 時段狀況`;
        if (!container) return;
        container.innerHTML = '';

        const activeEventsForDay = allCalendarEvents.filter(
            ev => ev.startDate <= dateStr && dateStr <= ev.endDate
        );
        if (activeEventsForDay.length > 0) {
            const banner = document.createElement('div');
            const firstColor = activeEventsForDay[0].color || '#3182ce';
            banner.style.cssText = `grid-column: 1 / -1; background: #ffffff; border: 1.5px solid ${firstColor}; color: ${firstColor}; padding: 8px 12px; border-radius: 6px; font-size: 0.88rem; font-weight: 600; margin-bottom: 6px; text-align: center; overflow-wrap: anywhere; word-break: break-word;`;
            banner.textContent = `🗓️ 跨天日程：${activeEventsForDay.map(e => `${e.title}（${e.startDate} ~ ${e.endDate}）`).join('、')}`;
            container.appendChild(banner);
        }

        if (fullBookingDates.has(dateStr)) {
            const fullNotice = document.createElement('div');
            fullNotice.className = 'full-booking-notice';
            fullNotice.style.gridColumn = '1 / -1';
            fullNotice.innerHTML = `
                <p style="color: #e53e3e; font-weight: bold; font-size: 1.1rem; margin-bottom: 8px;">🔒 當天為【全天包場】</p>
                <p style="color: #718096; font-size: 0.85rem;">暫不開放單時段預約。</p>
                ${isAdmin ? `<button id="cancel-full-booking-btn" class="submit-btn" style="background:#e53e3e; margin-top:12px;">取消此日全包場</button>` : ''}
            `;
            container.appendChild(fullNotice);

            if (isAdmin) {
                const cancelBtn = document.getElementById('cancel-full-booking-btn');
                if (cancelBtn) {
                    cancelBtn.addEventListener('click', async () => {
                        if (confirm(`確定要取消 ${dateStr} 的全包場設定嗎？`)) {
                            try {
                                const q = query(collection(db, "fullBookings"), where("date", "==", dateStr));
                                const querySnapshot = await getDocs(q);
                                querySnapshot.forEach(async (d) => {
                                    await deleteDoc(doc(db, "fullBookings", d.id));
                                });
                                alert("已成功取消全包場！");
                            } catch (err) {
                                console.error("取消全包場失敗：", err);
                            }
                        }
                    });
                }
            }
            return;
        }

        const slots = [...(allScheduleData[dateStr] || [])];

        if (slots.length === 0) {
            const emptyMsg = document.createElement('p');
            emptyMsg.className = 'placeholder-text';
            emptyMsg.style.gridColumn = '1 / -1';
            emptyMsg.textContent = '當天未排定任何時段';
            container.appendChild(emptyMsg);
            return;
        }

        // 依據時段的開始時間嚴格排序
        slots.sort((a, b) => {
            const startA = timeToMinutes(a.time.split(' - ')[0]);
            const startB = timeToMinutes(b.time.split(' - ')[0]);
            return startA - startB;
        });

        if (isAdmin) {
            const batchToolbar = document.createElement('div');
            batchToolbar.className = 'batch-toolbar';
            batchToolbar.style.cssText = 'grid-column: 1 / -1; display: flex; justify-content: space-between; align-items: center; background: #edf2f7; padding: 10px 14px; border-radius: 8px; margin-bottom: 8px; font-size: 0.9rem;';
            batchToolbar.innerHTML = `
                <label style="display: flex; align-items: center; gap: 6px; cursor: pointer;">
                    <input type="checkbox" id="select-all-checkbox"> 全選當日時段
                </label>
                <button id="batch-delete-btn" class="submit-btn" style="background: #e53e3e; padding: 6px 12px; font-size: 0.85rem;" disabled>刪除所選時段</button>
            `;
            container.appendChild(batchToolbar);
        }

        slots.forEach((slot) => {
            const card = document.createElement('div');
            const isAvail = slot.isAvailable;
            card.className = `slot-card ${isAvail ? 'available' : 'booked'} clickable`;
            
            const isBlocked = !isAvail && (slot.studentName === "不開放" || slot.lessonType === "不開放");

            let statusText = '可預約';
            if (!isAvail) {
                if (isBlocked) {
                    statusText = '全場不開放';
                } else if (isAdmin) {
                    const typeTag = slot.lessonType ? `[${slot.lessonType}] ` : '';
                    statusText = slot.studentName ? `已預約 ${typeTag}(${slot.studentName})` : '已預約';
                } else {
                    const typeTag = slot.lessonType ? `[${slot.lessonType}] ` : '';
                    statusText = slot.studentName ? `${typeTag}${maskName(slot.studentName)}` : '已預約';
                }
            }

            card.innerHTML = `
                ${isAdmin ? `<input type="checkbox" class="slot-select-checkbox" data-id="${slot.id}" style="margin-right: 6px;" onclick="event.stopPropagation()">` : ''}
                <span>${slot.time}</span>
                <span class="status-subtext" style="font-size: 0.85rem; font-weight: 500; ${isBlocked ? 'color: #e53e3e; font-weight: bold;' : ''}">${statusText}</span>
                ${isAdmin ? `
                    <div class="admin-actions">
                        <button class="edit-btn" title="編輯時段">✏️</button>
                        <button class="delete-btn" title="刪除時段">✕</button>
                    </div>
                ` : ''}
            `;

            card.addEventListener('click', async (e) => {
                if (e.target.closest('.admin-actions') || e.target.tagName === 'INPUT') return;

                if (!isAdmin) {
                    if (!isAvail) {
                        alert(isBlocked ? "此時段全場不開放！" : "此時段已被預約！");
                        return;
                    }
                    currentBookingSlotId = slot.id;
                    modalSlotInfo.textContent = `日期：${dateStr} ｜ 時段：${slot.time}`;
                    
                    if (bookingTypeSelect) {
                        bookingTypeSelect.selectedIndex = 0;
                        renderStudentNameInputs(bookingTypeSelect.value);
                    } else {
                        renderStudentNameInputs('1v1');
                    }
                    
                    bookingModal.classList.remove('hidden');
                } else {
                    if (isAvail) {
                        alert("此時段目前為可預約狀態（尚無預約）。");
                        return;
                    }
                    currentBookingSlotId = slot.id;
                    adminModalSlotInfo.textContent = `日期：${dateStr} ｜ 時段：${slot.time} ${slot.lessonType ? `(${slot.lessonType})` : ''}`;
                    
                    adminBookingList.innerHTML = `
                        <div style="display: flex; flex-direction: column; gap: 10px; padding: 12px; background: #f7fafc; border-radius: 8px;">
                            <div style="display: flex; align-items: center; gap: 8px;">
                                <label style="font-size: 0.85rem; font-weight: bold; color: #4a5568; min-width: 60px;">狀態/姓名:</label>
                                <input type="text" id="admin-edit-student-name" value="${slot.studentName || ''}" style="flex: 1; padding: 6px 8px; border: 1px solid #cbd5e0; border-radius: 4px; font-size: 0.9rem;">
                                <button type="button" id="save-student-name-btn" class="submit-btn" style="padding: 6px 12px; font-size: 0.85rem; width: auto;">更新</button>
                            </div>
                            <div style="display: flex; align-items: center; justify-content: space-between; border-top: 1px dashed #e2e8f0; padding-top: 8px;">
                                <span style="font-size: 0.85rem; color: #718096;">確認無誤後可解除鎖定/釋出：</span>
                                <label style="cursor: pointer; display: flex; align-items: center; gap: 4px; font-size: 0.85rem; color: #e53e3e; font-weight: bold;">
                                    <input type="checkbox" id="confirm-clear-booking" style="width: 16px; height: 16px; cursor: pointer;"> 確認並解除鎖定 (釋出)
                                </label>
                            </div>
                        </div>
                    `;
                    adminBookingModal.classList.remove('hidden');

                    const saveNameBtn = document.getElementById('save-student-name-btn');
                    const nameInputEl = document.getElementById('admin-edit-student-name');
                    if (saveNameBtn && nameInputEl) {
                        saveNameBtn.addEventListener('click', async () => {
                            const newName = nameInputEl.value.trim();
                            if (!newName) {
                                alert("內容不能為空白！");
                                return;
                            }
                            try {
                                await updateDoc(doc(db, "schedule", currentBookingSlotId), {
                                    studentName: newName
                                });
                                alert("更新成功！");
                            } catch (err) {
                                console.error("更新失敗：", err);
                                alert("更新失敗，請檢查主控台。");
                            }
                        });
                    }

                    const clearCheckbox = document.getElementById('confirm-clear-booking');
                    if (clearCheckbox) {
                        clearCheckbox.addEventListener('change', async (ev) => {
                            if (ev.target.checked) {
                                if (confirm(`確定要解除此時段的鎖定並重新釋出為可預約嗎？`)) {
                                    try {
                                        const targetDateStr = dateStr;
                                        const targetTimeStr = slot.time || "";
                                        const rawNames = (slot.studentName && slot.studentName !== "不開放")
                                            ? String(slot.studentName).split('、').map(n => n.trim()).filter(n => n !== "")
                                            : [];

                                        await updateDoc(doc(db, "schedule", currentBookingSlotId), {
                                            isAvailable: true,
                                            studentName: "",
                                            lessonType: ""
                                        });

                                        if (rawNames.length > 0 && targetDateStr && targetTimeStr) {
                                            const logsSnap = await getDocs(
                                                query(
                                                    collection(db, "lessonLogs"),
                                                    where("date", "==", targetDateStr),
                                                    where("time", "==", targetTimeStr)
                                                )
                                            );

                                            const deletePromises = [];
                                            logsSnap.forEach((logDoc) => {
                                                const logData = logDoc.data();
                                                if (rawNames.includes((logData.studentName || "").trim())) {
                                                    deletePromises.push(deleteDoc(doc(db, "lessonLogs", logDoc.id)));
                                                }
                                            });

                                            if (deletePromises.length > 0) {
                                                await Promise.all(deletePromises);
                                            }
                                        }

                                        adminBookingModal.classList.add('hidden');
                                        alert("已成功解除鎖定並釋出時段！");
                                    } catch (err) {
                                        console.error("釋出時段失敗：", err);
                                        alert("釋出失敗，請檢查主控台。");
                                    }
                                } else {
                                    ev.target.checked = false;
                                }
                            }
                        });
                    }
                }
            });

            if (isAdmin) {
                const editBtn = card.querySelector('.edit-btn');
                if (editBtn) {
                    editBtn.addEventListener('click', async (e) => {
                        e.stopPropagation();
                        const newTime = prompt(`請輸入修改後的時段 (格式範例: 10:00 - 12:00)：`, slot.time);
                        if (newTime && newTime.trim() !== "" && newTime !== slot.time) {
                            try {
                                await updateDoc(doc(db, "schedule", slot.id), { time: newTime.trim() });
                                alert("時段修改成功！");
                            } catch (err) {
                                console.error("修改失敗：", err);
                            }
                        }
                    });
                }

                const delBtn = card.querySelector('.delete-btn');
                if (delBtn) {
                    delBtn.addEventListener('click', async (e) => {
                        e.stopPropagation();
                        if (confirm(`確定要刪除 ${slot.time} 時段嗎？`)) {
                            try { await deleteDoc(doc(db, "schedule", slot.id)); } 
                            catch (err) { console.error(err); }
                        }
                    });
                }
            }
            container.appendChild(card);
        });

        if (isAdmin) {
            const selectAllCheckbox = document.getElementById('select-all-checkbox');
            const batchDeleteBtn = document.getElementById('batch-delete-btn');
            const itemCheckboxes = container.querySelectorAll('.slot-select-checkbox');

            function updateBatchButtonState() {
                const checkedCount = container.querySelectorAll('.slot-select-checkbox:checked').length;
                if (batchDeleteBtn) {
                    batchDeleteBtn.disabled = checkedCount === 0;
                    batchDeleteBtn.textContent = checkedCount > 0 ? `刪除所選時段 (${checkedCount})` : `刪除所選時段`;
                }
            }

            if (selectAllCheckbox) {
                selectAllCheckbox.addEventListener('change', (e) => {
                    const isChecked = e.target.checked;
                    itemCheckboxes.forEach(cb => cb.checked = isChecked);
                    updateBatchButtonState();
                });
            }

            itemCheckboxes.forEach(cb => {
                cb.addEventListener('change', () => {
                    updateBatchButtonState();
                    if (selectAllCheckbox) {
                        selectAllCheckbox.checked = Array.from(itemCheckboxes).every(item => item.checked);
                    }
                });
            });

            if (batchDeleteBtn) {
                batchDeleteBtn.addEventListener('click', async () => {
                    const checkedBoxes = container.querySelectorAll('.slot-select-checkbox:checked');
                    if (checkedBoxes.length === 0) return;

                    if (confirm(`確定要刪除選取的 ${checkedBoxes.length} 個時段嗎？`)) {
                        try {
                            const batch = writeBatch(db);
                            checkedBoxes.forEach(cb => {
                                const id = cb.getAttribute('data-id');
                                batch.delete(doc(db, "schedule", id));
                            });
                            await batch.commit();
                            alert("所選時段已成功批量刪除！");
                        } catch (err) {
                            console.error("批量刪除失敗：", err);
                        }
                    }
                });
            }
        }
    }

    // ==========================================
    // 設定指定時段不開放（完整區間不切分，如 10:00 - 12:00）
    // ==========================================
    if (setPartialBlockBtn) {
        setPartialBlockBtn.addEventListener('click', async () => {
            const dateVal = inputDate.value;
            const startVal = startTimeInput.value;
            const endVal = endTimeInput.value;

            if (!dateVal || !startVal || !endVal) {
                alert("請完整選擇日期與開始/結束時間！");
                return;
            }

            const totalStartMin = timeToMinutes(startVal);
            const totalEndMin = timeToMinutes(endVal);

            if (totalStartMin >= totalEndMin) {
                alert("結束時間必須大於開始時間！");
                return;
            }

            const timeStr = `${startVal} - ${endVal}`;

            if (!confirm(`確定要將 ${dateVal} 的【${timeStr}】設定為【全場不開放】（一整個時段不切分）嗎？`)) {
                return;
            }

            try {
                const scheduleRef = collection(db, "schedule");
                const existingSlots = allScheduleData[dateVal] || [];
                const matched = existingSlots.find(slot => slot.time === timeStr);

                if (matched) {
                    const docRef = doc(db, "schedule", matched.id);
                    await updateDoc(docRef, {
                        isAvailable: false,
                        studentName: "不開放",
                        lessonType: "不開放"
                    });
                } else {
                    await addDoc(scheduleRef, {
                        date: dateVal,
                        time: timeStr,
                        isAvailable: false,
                        studentName: "不開放",
                        lessonType: "不開放"
                    });
                }

                alert(`區間鎖定成功！\n已將 ${timeStr} 設為全場不開放。`);

            } catch (error) {
                console.error("設定指定時段不開放失敗：", error);
                alert("設定失敗，請檢查主控台。");
            }
        });
    }

    // ==========================================
    // 彈窗事件監聽、Discord 通知與自動建立學員/上課紀錄
    // ==========================================
    if (modalCancelBtn) {
        modalCancelBtn.addEventListener('click', () => {
            bookingModal.classList.add('hidden');
        });
    }

    if (bookingForm) {
        bookingForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            
            const allInputs = Array.from(document.querySelectorAll('.booking-student-name-item'));
            const requiredInputs = allInputs.filter(input => input.required);
            const isMissingRequired = requiredInputs.some(input => input.value.trim() === "");

            const names = allInputs
                .map(input => input.value.trim())
                .filter(name => name !== "");

            const lessonType = bookingTypeSelect ? bookingTypeSelect.value : "1v1";
            
            if (isMissingRequired || names.length === 0 || !currentBookingSlotId) {
                alert("請完整填寫必填的學員姓名！");
                return;
            }

            const combinedStudentNames = names.join('、');

            let targetDateStr = selectedDate;
            let targetTimeStr = "";
            let targetSlotInfo = "未知時段";
            for (const date in allScheduleData) {
                const found = allScheduleData[date].find(s => s.id === currentBookingSlotId);
                if (found) {
                    targetDateStr = date;
                    targetTimeStr = found.time;
                    targetSlotInfo = `日期：${date} ｜ 時段：${found.time}`;
                    break;
                }
            }

            try {
                await updateDoc(doc(db, "schedule", currentBookingSlotId), {
                    isAvailable: false,
                    studentName: combinedStudentNames,
                    lessonType: lessonType
                });

                for (const singleName of names) {
                    const cleanName = singleName.trim();
                    if (!cleanName) continue;

                    try {
                        const studentSnap = await getDocs(
                            query(collection(db, "students"), where("name", "==", cleanName))
                        );
                        if (studentSnap.empty) {
                            await addDoc(collection(db, "students"), {
                                name: cleanName,
                                tag: "",
                                level: "",
                                contact: "",
                                note: "由預約系統自動建立",
                                createdAt: new Date().toISOString()
                            });
                        }

                        await addDoc(collection(db, "lessonLogs"), {
                            studentName: cleanName,
                            date: targetDateStr,
                            time: targetTimeStr,
                            lessonType: lessonType,
                            status: "已預約",
                            content: "",
                            createdAt: new Date().toISOString()
                        });
                    } catch (logErr) {
                        console.warn(`自動建立 ${cleanName} 的上課紀錄失敗：`, logErr);
                    }
                }

                try {
                    const DISCORD_WEBHOOK_URL = "https://discord.com/api/webhooks/1570461741995917352/gdHO5nE9_leWt1viBpDxAKE1lAzg67I7UiosB9uQ5d_T7g2588qYNc6F3_CNw7-CRyM2";
                    const message = `🔔 **【新預約通知】**\n🏷️ **課程類型**：\`${lessonType}\`\n👤 **學員姓名**：${combinedStudentNames}\n⏰ **${targetSlotInfo}**`;
                    
                    await fetch(DISCORD_WEBHOOK_URL, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json; charset=utf-8' },
                        body: JSON.stringify({ content: message })
                    });
                } catch (discordErr) {
                    console.warn("Discord 通知發送失敗，但預約已成功寫入：", discordErr);
                }

                bookingModal.classList.add('hidden');
                alert(`預約成功！`);
                
            } catch (err) {
                console.error("預約寫入失敗：", err);
                alert("預約失敗，請稍後再試。");
            }
        });
    }

    if (adminModalCloseBtn) {
        adminModalCloseBtn.addEventListener('click', () => {
            adminBookingModal.classList.add('hidden');
        });
    }

    // 管理者面板登入切換
    if (adminToggleBtn) {
        adminToggleBtn.addEventListener('click', () => {
            if (!isAdmin) {
                const pwd = prompt("請輸入管理者密碼：");
                if (pwd === "101010") {
                    applyAdminState(true, true, true);
                } else if (pwd !== null) {
                    alert("密碼錯誤！");
                }
            } else {
                applyAdminState(false, true, false);
            }
        });
    }

    // 長時段自動切片批次新增（維持 40 分鐘切片供一般預約使用）
    if (addSlotForm) {
        addSlotForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const dateVal = inputDate.value;
            const startVal = startTimeInput.value;
            const endVal = endTimeInput.value;

            if (!dateVal || !startVal || !endVal) {
                alert("請完整選擇日期與總開始/結束時間！");
                return;
            }

            const totalStartMin = timeToMinutes(startVal);
            const totalEndMin = timeToMinutes(endVal);

            if (totalStartMin >= totalEndMin) {
                alert("結束時間必須大於開始時間！");
                return;
            }

            const [year, month, day] = dateVal.split('-').map(Number);
            const dayOfWeek = new Date(year, month - 1, day).getDay();
            const isWeekday = dayOfWeek >= 1 && dayOfWeek <= 5;
            const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;

            let iceBreaks = [];
            if (isWeekday) {
                iceBreaks.push({ start: 880, end: 900 });
            } else if (isWeekend) {
                iceBreaks.push({ start: 830, end: 860 });
                iceBreaks.push({ start: 1010, end: 1040 });
            }

            let currentStart = totalStartMin;
            const slotsToCreate = [];

            while (currentStart + 40 <= totalEndMin) {
                let currentEnd = currentStart + 40;
                let hitIceBreak = false;

                for (let ice of iceBreaks) {
                    if (currentStart < ice.end && currentEnd > ice.start) {
                        currentStart = ice.end;
                        hitIceBreak = true;
                        break;
                    }
                }

                if (hitIceBreak) continue;

                slotsToCreate.push(`${minutesToTimeString(currentStart)} - ${minutesToTimeString(currentEnd)}`);
                currentStart = currentEnd;
            }

            if (slotsToCreate.length === 0) {
                alert("在您選取的區間內沒有產生任何有效時段。");
                return;
            }

            const previewText = slotsToCreate.join('\n');
            if (!confirm(`系統將為您自動切片並新增以下 ${slotsToCreate.length} 個時段：\n\n${previewText}\n\n確定要寫入資料庫嗎？`)) {
                return;
            }

            try {
                const batch = writeBatch(db);
                const scheduleRef = collection(db, "schedule");
                const existingSlots = allScheduleData[dateVal] || [];
                let addedCount = 0;

                for (const timeStr of slotsToCreate) {
                    const isDuplicate = existingSlots.some(slot => slot.time === timeStr);
                    if (!isDuplicate) {
                        const newDocRef = doc(scheduleRef);
                        batch.set(newDocRef, {
                            date: dateVal,
                            time: timeStr,
                            isAvailable: true,
                            studentName: ""
                        });
                        addedCount++;
                    }
                }

                if (addedCount > 0) await batch.commit();
                alert(`批次自動切片完成！\n成功新增：${addedCount} 個時段`);

            } catch (error) {
                console.error("批次新增失敗：", error);
            }
        });
    }

    // 每週反覆新增
    if (repeatWeeklyBtn) {
        repeatWeeklyBtn.addEventListener('click', async () => {
            const baseDateStr = inputDate.value;
            const startVal = startTimeInput.value;
            const endVal = endTimeInput.value;
            const weeks = parseInt(document.getElementById('repeat-weeks').value, 10);

            if (!baseDateStr || !startVal || !endVal) {
                alert("請先選擇起始日期與總起訖時間！");
                return;
            }

            if (!confirm(`確定要從 ${baseDateStr} 開始，自動切片並連續重複新增未來 ${weeks} 週嗎？`)) {
                return;
            }

            try {
                const batch = writeBatch(db);
                const scheduleRef = collection(db, "schedule");

                const [year, month, day] = baseDateStr.split('-').map(Number);
                let currentDate = new Date(year, month - 1, day);
                let totalAdded = 0;

                for (let i = 0; i < weeks; i++) {
                    const y = currentDate.getFullYear();
                    const m = String(currentDate.getMonth() + 1).padStart(2, '0');
                    const d = String(currentDate.getDate()).padStart(2, '0');
                    const targetDateStr = `${y}-${m}-${d}`;

                    const dayOfWeek = currentDate.getDay();
                    const isWeekday = dayOfWeek >= 1 && dayOfWeek <= 5;
                    const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;

                    let iceBreaks = [];
                    if (isWeekday) iceBreaks.push({ start: 880, end: 900 });
                    else if (isWeekend) {
                        iceBreaks.push({ start: 830, end: 860 });
                        iceBreaks.push({ start: 1010, end: 1040 });
                    }

                    let curStart = timeToMinutes(startVal);
                    const tEnd = timeToMinutes(endVal);
                    const daySlotsToCreate = [];

                    while (curStart + 40 <= tEnd) {
                        let curEnd = curStart + 40;
                        let hit = false;
                        for (let ice of iceBreaks) {
                            if (curStart < ice.end && curEnd > ice.start) {
                                curStart = ice.end;
                                hit = true;
                                break;
                            }
                        }
                        if (hit) continue;
                        daySlotsToCreate.push(`${minutesToTimeString(curStart)} - ${minutesToTimeString(curEnd)}`);
                        curStart = curEnd;
                    }

                    const existingSlots = allScheduleData[targetDateStr] || [];
                    for (const timeStr of daySlotsToCreate) {
                        if (!existingSlots.some(s => s.time === timeStr)) {
                            const newDocRef = doc(scheduleRef);
                            batch.set(newDocRef, {
                                date: targetDateStr,
                                time: timeStr,
                                isAvailable: true,
                                studentName: ""
                            });
                            totalAdded++;
                        }
                    }

                    currentDate.setDate(currentDate.getDate() + 7);
                }

                if (totalAdded > 0) await batch.commit();
                alert(`每週反覆新增完成！\n總共成功新增：${totalAdded} 個時段`);

            } catch (error) {
                console.error("每週批次新增失敗：", error);
            }
        });
    }

    // 一鍵設定全包場
    if (setFullBookingBtn) {
        setFullBookingBtn.addEventListener('click', async () => {
            const dateVal = inputDate.value;
            if (!dateVal) {
                alert("請先選擇要設為全包場的日期！");
                return;
            }

            if (confirm(`確定要將 ${dateVal} 設定為【全天包場】嗎？`)) {
                try {
                    await addDoc(collection(db, "fullBookings"), {
                        date: dateVal,
                        createdAt: new Date()
                    });
                    alert(`${dateVal} 已成功設定為全天包場！`);
                } catch (err) {
                    console.error("設定全包場失敗：", err);
                }
            }
        });
    }

    // ==========================================
    // 薪資與報表匯出功能模組
    // ==========================================
    const salaryRates = {
        "1v1": 400,
        "1v2": 600,
        "1v3": 700,
        "團體": 700,
        "團體課": 700,
        "團體體驗": 700,
        "團體體驗課": 700
    };

    const salaryMonthInput = document.getElementById('salary-month-input');
    const previewSalaryBtn = document.getElementById('preview-salary-btn');
    const exportSalaryCsvBtn = document.getElementById('export-salary-csv-btn');
    const salaryPreviewContainer = document.getElementById('salary-preview-container');

    if (salaryMonthInput) {
        salaryMonthInput.value = selectedDate.substring(0, 7);
    }

    function getBookedDataForMonth(yearMonthStr) {
        const results = [];
        for (const dateStr in allScheduleData) {
            if (dateStr.startsWith(yearMonthStr)) {
                const slots = allScheduleData[dateStr];
                slots.forEach(slot => {
                    if (!slot.isAvailable && slot.studentName && slot.studentName !== "不開放") {
                        results.push({
                            date: dateStr,
                            time: slot.time,
                            type: slot.lessonType || "1v1",
                            name: slot.studentName
                        });
                    }
                });
            }
        }
        results.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
        return results;
    }

    if (previewSalaryBtn) {
        previewSalaryBtn.addEventListener('click', () => {
            const ym = salaryMonthInput?.value;
            if (!ym) {
                alert("請先選擇結算月份！");
                return;
            }

            const records = getBookedDataForMonth(ym);
            if (!salaryPreviewContainer) return;

            if (records.length === 0) {
                salaryPreviewContainer.innerHTML = `<p style="color: #718096; margin: 0;">${ym} 無任何已成交預約紀錄。</p>`;
                return;
            }

            let total = 0;
            let html = `<table style="width:100%; border-collapse:collapse; font-size:0.8rem;">
                <tr style="background:#edf2f7; text-align:left;">
                    <th style="padding:4px;">日期</th>
                    <th style="padding:4px;">時段</th>
                    <th style="padding:4px;">種類</th>
                    <th style="padding:4px;">學員</th>
                    <th style="padding:4px; text-align:right;">薪資</th>
                </tr>`;

            records.forEach(r => {
                const rate = salaryRates[r.type] || 400;
                total += rate;
                html += `<tr style="border-bottom:1px solid #edf2f7;">
                    <td style="padding:4px;">${r.date}</td>
                    <td style="padding:4px;">${r.time}</td>
                    <td style="padding:4px;">${r.type}</td>
                    <td style="padding:4px;">${r.name}</td>
                    <td style="padding:4px; text-align:right;">$${rate}</td>
                </tr>`;
            });

            html += `<tr style="font-weight:bold; background:#e2e8f0;">
                <td colspan="4" style="padding:6px; text-align:right;">本月總薪資：</td>
                <td style="padding:6px; text-align:right; color:#2b6cb0;">$${total}</td>
            </tr></table>`;

            salaryPreviewContainer.innerHTML = html;
        });
    }

    if (exportSalaryCsvBtn) {
        exportSalaryCsvBtn.addEventListener('click', () => {
            const ym = salaryMonthInput?.value;
            if (!ym) {
                alert("請先選擇結算月份！");
                return;
            }

            const records = getBookedDataForMonth(ym);
            if (records.length === 0) {
                alert(`${ym} 沒有可匯出的預約紀錄！`);
                return;
            }

            let csvContent = "\uFEFF日期,時間,課程種類,學員名字,薪資\n";
            let totalSalary = 0;

            records.forEach(r => {
                const rate = salaryRates[r.type] || 400;
                totalSalary += rate;
                const safeName = `"${r.name.replace(/"/g, '""')}"`;
                csvContent += `${r.date},${r.time},${r.type},${safeName},${rate}\n`;
            });

            csvContent += `,,,總計,${totalSalary}\n`;

            const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `教練薪資報表_${ym}.csv`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
        });
    }

    // ==========================================
    // Firebase 即時連動
    // ==========================================
    onSnapshot(collection(db, "schedule"), (snapshot) => {
        allScheduleData = {};
        snapshot.forEach((doc) => {
            const data = doc.data();
            if (!allScheduleData[data.date]) allScheduleData[data.date] = [];
            allScheduleData[data.date].push({ id: doc.id, ...data });
        });
        refreshAllDots();
        renderRightSlots(selectedDate);
    });

    onSnapshot(collection(db, "fullBookings"), (snapshot) => {
        fullBookingDates.clear();
        snapshot.forEach((doc) => {
            const data = doc.data();
            if (data.date) fullBookingDates.add(data.date);
        });
        refreshAllDots();
        renderRightSlots(selectedDate);
    });

    onSnapshot(collection(db, "calendarEvents"), (snapshot) => {
        allCalendarEvents = [];
        snapshot.forEach((docSnap) => {
            allCalendarEvents.push({ id: docSnap.id, ...docSnap.data() });
        });
        syncFullCalendarEvents();
        renderAdminMultiDayList();
        renderRightSlots(selectedDate);
    });
});
