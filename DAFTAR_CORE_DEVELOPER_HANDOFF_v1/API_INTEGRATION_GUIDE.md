# دليل ربط API

كل مسار محاسبي يستلزم جلسة `daftar_session` بعد تسجيل الدخول و`x-company-id` للشركة. تحقق الخادم من العضوية الحالية، وليس فقط ما حفظه المستهلك عند الدخول. بيانات الدخول أو cookie أو reauth لا تدخل سجلات المستهلك ولا الحزمة. الأمثلة هنا بيانات وهمية، ومعرّفات الحسابات والأسطر تستبدل بما أعادته الشركة الفعلية.

## الربط بالتسلسل

| المستهلك | القراءة/الأمر | الالتزام |
|---|---|---|
| الدليل | GET `/api/accounts`، POST `/api/accounts`، PATCH `/api/accounts/:id/structure`، POST `/api/accounts/:id/definitions` | لا كتابة مباشرة للحسابات أو تعريفاتها في SQL |
| اليومية | POST `/api/drafts` ثم POST `/api/drafts/:id/post` مع version؛ POST `/api/entries` للقيد المباشر | النصوص العشرية، request_id للنية الجديدة؛ المسودة لا تدخل الأرصدة |
| الأستاذ | GET `/api/books/ledger?account_id=...&from=...&to=...&mode=raw` | احتفظ بمعرّف كل سطر وترتيبه؛ لا تجمع الأسطر المتكررة بما يفقد التتبع |
| الميزان | GET `/api/books/trial-balance?from=...&to=...&mode=raw` | الأعمدة الستة، وإجمالي الحسابات النهائية دون تكرار الآباء |
| القوائم | GET `/api/statements/income_statement` أو `balance_sheet` أو `equity_changes` أو `cash_flow` | الاستجابة `{current,comparison}`؛ الفترة والنطاق ظاهرين |
| التصدير | GET `/api/export/:type` | CSV بمنزلتين محفوظتين، مع تحييد صيغة الخلية النصية |
| النسخ | POST `/api/snapshots` وGET `/api/snapshots/:id` | نوع ونطاق وreauth عند approve؛ لا تحوّل stale إلى نسخة حية بصمت |

مثال نية يومية: `{ "date":"2026-01-03", "description":"عملية وهمية", "purpose":"normal", "request_id":"integration-example-001", "lines":[{"account_id":101,"debit":"13.37"},{"account_id":201,"credit":"13.37"}] }`. المعرفان مجرد مثال؛ يرفض الخادم مرجع شركة أخرى. لا ترسل origin أو created_by أو closing_run_id، ولا تستخدم مسار النشر الداخلي. دليل التنفيذ الفعلي والأرقام الأصلية في بيانات الاختبارات المستقلة، لا في المعرفات التوضيحية هذه.

## الأخطاء وإعادة المحاولة

400 للمدخل أو القاعدة المحاسبية غير الصالحة؛ 401 دون جلسة؛ 403 للصلاحية والنطاق؛ 404 لمورد غير موجود في الشركة؛ 409 لتعارض نسخة أو هوية طلب أو تزامن. الشكل `{error}` وقد يزيد `{details}` في تعارض هوية مستند، بمعلومات موثوقة عن المستند المحفوظ (المعرف/الرقم/المسار). لا تتعامل مع كل 409 كتكرار ناجح؛ إذا كان المحتوى مختلفًا يحتاج نية جديدة معلنة. 500 لا يعني فشل الالتزام يقينًا؛ أعد الهوية والمحتوى نفسيهما للتحقق.

## التدفقات النقدية

POST `/api/cash-flow/policies` يأخذ valid_from/valid_to وmethod=`direct` وframework=`ias7_design_basis` وentity_basis=`general_no_specified_main_activity` وسياسات interest_paid/interest_received/dividends_received/dividends_paid/income_taxes وrationale. annual_period_start وregime مشتقان من السنة المسجلة ولا يرسلها العميل. لا تغير إطار الشركة إلى IFRS كامل بهذا الأمر.

مثال السياسة المختبرة لعام 2026: `{ "valid_from":"2026-01-01", "valid_to":"2026-12-31", "method":"direct", "framework":"ias7_design_basis", "entity_basis":"general_no_specified_main_activity", "interest_paid":"financing", "interest_received":"investing", "dividends_received":"investing", "dividends_paid":"financing", "income_taxes":"operating", "rationale":"سياسة معلنة لاختبار مستقل" }`.

POST `/api/cash-flow/account-definitions`: account_id وvalid_from وkind=`cash|cash_equivalent|non_cash` وrationale، ومع غير النقد activity=`operating|investing|financing` أو null وsemantic. لا يستدل من رمز الحساب أو اسمه وحده. تعريف المعادل إقرار للمعنى يحتاج المبرر المناسب؛ لا محرك استثمار جديد.

POST `/api/cash-flow/entry-classifications`: entry_id وallocations وreason، وnoncash_note اختياري. التخصيص `{cash_line_id, counterpart_line_id, amount:"5.00", activity:"financing"}` يشير إلى أسطر القيد الحقيقي نفسه. يجب تغطية جميع أسطر النقد بالكامل، واحترام الاتجاه وسعة المقابل والسياسة؛ التحويل الداخلي يحتاج طرفين متعاكسين مطابقين. لا تخصص فرقًا تقديريًا ولا تكتب مبلغ اليومية.

GET `/api/reports/cash-flow?from=2026-01-01&to=2026-01-31` يعيد التقرير مباشرة؛ GET `/api/statements/cash_flow` يعيده بعقد القوائم والمقارنة. يحتفظ التقرير بأقسام المقبوضات والمدفوعات وصافي الأنشطة ومكونات النقد والمطابقة وبنود المركز المالي وبكل روابط الأسطر وبالتحويلات وغير النقد والمشكلات. issues تعني أن القائمة لا تصلح للاعتماد؛ لا يكفي reconciliation.balanced وحده. الصيغة العامة للنسخ: `{ "report_type":"cash_flow", "params":{"from":"2026-01-01","to":"2026-01-31"}, "approve":false }`؛ اعتماد الشركة يحتاج reauth صادرًا للعملية الصحيحة.

## القنوات القائمة وحدود المستهلك

الفاتورة والسند لهما عقد request_id ومحتوى خاص مثبت، وليس ضمانًا مستنتجًا من اليومية. لا تستخدم عكس GL العام بوصفه إلغاء وثيقة أو مرتجعًا أو استرجاع مخزون؛ المالك أبقى العكس العام وأجّل سياسة تسوية الفاتورة والضريبة والمخزون؛ هذا المسار خارج قبول التكامل الحالي لنواة القيود، وفق POLICY_DECISIONS. السند يلغى بإجراء مالكه الذري. تصحيح يدوي لا يعلن إلغاء الوثيقة التجارية.

معاينة المساعد بلا أثر مالي؛ التأكيد يعيد التحقق ويقارن الأثر المالي المحلول (الحسابات والمبالغ والأبعاد والتكلفة) بما عُرض. إذا تغير يرفض 409 ويلزم عرض جديد. نجاح هذا العقد لا يعني اعتماد الاستنتاج المحاسبي لنموذج خارجي؛ لم يستدع اختبارنا نموذجًا خارجيًا.

الواجهة الحالية اختبرت برحلة محدودة ومبلغ 25.00. تعتمد الواجهات الجديدة النصوص المالية الدقيقة و`*_exact` وتنسّقها دون تحويل إلى Number. لا تمنح رحلة التوافق المحدودة اعتماد عرض المبالغ الكبيرة في كل شاشة قديمة؛ راجع KNOWN_LIMITATIONS قبل الدمج.
