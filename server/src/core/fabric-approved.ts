// Approved fabric chart, transcribed from «شجرة حسابات تجارة الأقمشة المعتمدة» (2026-10-15).
// 236 accounts: 57 groups, 179 posting. Optional modules stay out until the company turns them on.
export const APPROVED_FABRIC_ACCOUNTS = [
  {
    "code": "1",
    "name": "الأصول",
    "parent": null,
    "classification": "asset",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11",
    "name": "الأصول المتداولة",
    "parent": "1",
    "classification": "asset",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "111",
    "name": "النقدية والبنوك",
    "parent": "11",
    "classification": "asset",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "1111",
    "name": "الصناديق",
    "parent": "111",
    "classification": "asset",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "111101",
    "name": "الصندوق الرئيسي",
    "parent": "1111",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 1
    },
    "description": "حسب وسيلة الدفع — تحصيل وصرف نقدي؛ ربط بصندوق فعلي — يُنشأ صندوق لكل وعاء نقد فعلي عند الحاجة؛ لا يكرر التحصيل كعهدة وصندوق.",
    "ref_function": "cash_main",
    "module": null
  },
  {
    "code": "1112",
    "name": "الحسابات البنكية",
    "parent": "111",
    "classification": "asset",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "111201",
    "name": "الحساب البنكي التشغيلي",
    "parent": "1112",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 1
    },
    "description": "حسب وسيلة الدفع — تحويلات وتسويات؛ ربط بحساب بنكي فعلي — اسم مقترح؛ حساب أستاذ لكل حساب بنكي فعلي ولو في البنك نفسه. الحساب المشترك لا يكرر للفروع.",
    "ref_function": "bank_main",
    "module": null
  },
  {
    "code": "112",
    "name": "الذمم التجارية المدينة",
    "parent": "11",
    "classification": "asset",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11201",
    "name": "العملاء",
    "parent": "112",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 3
    },
    "description": "أساسي — فواتير العملاء والتحصيل؛ دفتر عملاء مساعد — الرصيد يطابق مجموع دفتر العملاء. لا يلزم حساب أستاذ لكل عميل.",
    "ref_function": "trade_receivables",
    "module": null
  },
  {
    "code": "11209",
    "name": "مخصص انخفاض الذمم التجارية",
    "parent": "112",
    "classification": "asset",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 3
    },
    "description": "حسب سياسة الائتمان — مقابل أصل؛ ربط بتقييم الذمم — يخفض صافي الذمم؛ ليس التزامًا. مصروفه 54015، وشطب دين سبق تغطيته لا يكرر الخسارة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "113",
    "name": "مخزون البضاعة المملوكة",
    "parent": "11",
    "classification": "asset",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11301",
    "name": "مخزون الأقمشة",
    "parent": "113",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 4
    },
    "description": "أساسي — رقابة المخزون؛ دفتر أصناف ولفات ومستودعات — جرد مستمر. المتر والطول الفعلي لكل لفة والبواقي واللون والدفعة تفاصيل مخزنية.",
    "ref_function": "inventory",
    "module": null
  },
  {
    "code": "11302",
    "name": "مخزون مستلزمات معدة للبيع",
    "parent": "113",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 4
    },
    "description": "عند بيع المستلزمات — رقابة مخزون المستلزمات؛ يقابله 51002 — للمستلزمات التجارية المباعة؛ أدوات التشغيل المستهلكة ليست بضاعة للبيع.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11303",
    "name": "بضاعة مملوكة بالطريق",
    "parent": "113",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 4
    },
    "description": "عند وجود بضاعة بالطريق — رقابة شحنات مملوكة لم تستلم بالموقع — يبدأ الإثبات عند تحقق الملكية/السيطرة وفق العقد؛ لا يعاد احتسابها ضمن مخزون الموقع.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11304",
    "name": "بضاعة مملوكة لدى الغير",
    "parent": "113",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 4
    },
    "description": "عند استخدام حساب مستقل — رقابة بضاعة المنشأة لدى وكيل أو موقع خارجي — بديل عن تتبع الموقع الخارجي تحت الحساب الأصلي؛ يُختار أسلوب واحد لمنع التكرار.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11309",
    "name": "مخصص انخفاض قيمة المخزون",
    "parent": "113",
    "classification": "asset",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 4
    },
    "description": "حسب سياسة المخزون — مقابل أصل؛ ربط بتقييم صافي القيمة القابلة للتحقق — انخفاض قيمة دون نقص كمية؛ يقابله 52002. استهلاك المخصص عند التخلص يمنع تكرار الخسارة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "114",
    "name": "مقدمات ومصروفات مدفوعة مقدمًا",
    "parent": "11",
    "classification": "asset",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11401",
    "name": "دفعات مقدمة لموردي البضاعة",
    "parent": "114",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 5
    },
    "description": "عند دفع مقدم مورد — مقدمات شراء؛ دفتر موردين وتسوية مع الفاتورة — لا تسجل مخزونًا قبل تحقق شروط الاعتراف؛ تفصل عن الدائن التجاري دون مقاصة صامتة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11402",
    "name": "مصروفات مدفوعة مقدمًا متداولة",
    "parent": "114",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 6
    },
    "description": "عند دفع مصروف مقدم — جدول استنفاد مصروفات مقدمًا — للجزء المتداول؛ الطويل في 12305. معالجة إيجار حق الاستخدام تتبع إطار المنشأة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11403",
    "name": "مقدمات وعهد الشحن والتخليص",
    "parent": "114",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 6
    },
    "description": "عند الاستيراد — عهد مخلصين ووكلاء شحن؛ دفتر شحنات — تسوى بمستندات مؤيدة؛ يفصل المسترد من المصروف وتكلفة الشحنة والضريبة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "115",
    "name": "حقوق ضريبية متداولة",
    "parent": "11",
    "classification": "asset",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11501",
    "name": "ضريبة قيمة مضافة على المدخلات قابلة للاسترداد",
    "parent": "115",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 7
    },
    "description": "حسب الملف الضريبي — ضريبة مشتريات ومصروفات وأصول؛ دفتر ضريبة — فقط الجزء القابل للاسترداد. غير القابل يتبع تكلفة العملية؛ المعدل من إعدادات الضريبة.",
    "ref_function": "input_vat",
    "module": null
  },
  {
    "code": "11502",
    "name": "ضريبة قيمة مضافة مستحقة الاسترداد بعد التسوية",
    "parent": "115",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 7
    },
    "description": "حسب الملف الضريبي — صافي حق مؤيد بإقرار وتسوية ضريبية — لا يكرر المدخلات؛ الترحيل إليه بقيد تسوية. عرض الصافي يتبع الحق النظامي.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11503",
    "name": "دفعات زكاة أو ضريبة دخل مقدمة",
    "parent": "115",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 7
    },
    "description": "عند الانطباق — دفعات ضريبية تحت التسوية — تفصل حسب نوع الحق والجهة في الدفتر المساعد؛ لا تعامل كضريبة مدخلات.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "116",
    "name": "حقوق وذمم أخرى متداولة",
    "parent": "11",
    "classification": "asset",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11601",
    "name": "مبالغ مستحقة من المالك أو الشركاء متداولة",
    "parent": "116",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 8
    },
    "description": "عند وجود حق قابل للتحصيل — طرف ذو علاقة؛ سجل المالك والاستحقاق — قرض/ذمة حقيقية للمنشأة على المالك؛ لا تحوّل كل مسحوب شخصي تلقائيًا إلى أصل.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11602",
    "name": "سلف وحقوق على الموظفين",
    "parent": "116",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 2
    },
    "description": "عند وجود حق على موظف — دفتر موظفين وعهد وتسويات — للحق القابل للتحصيل على الموظف. النقد الذي يبقى للمنشأة لدى مندوب يتتبع كنقدية بحسب حقيقته؛ لا يكرر.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11603",
    "name": "تأمينات وودائع مستردة متداولة",
    "parent": "116",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 2
    },
    "description": "عند وجود وديعة — حقوق بعقود واستحقاق موثق — الجزء المتداول فقط؛ ما كان غير متداول يعرض في 12302.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11604",
    "name": "مستحقات جهات الدفع والتحصيل",
    "parent": "116",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 2
    },
    "description": "عند البطاقات أو البوابات — مطابقة دفعات البطاقة والبوابة مع التسوية البنكية — ليست نقدية متاحة تلقائيًا. تسوى بالمبلغ الإجمالي والرسوم والضريبة المؤيدة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11605",
    "name": "تعويضات ومطالبات مستحقة على الموردين والناقلين",
    "parent": "116",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 2
    },
    "description": "عند وجود مطالبة معترف بها — دفتر مطالبات ومستندات؛ طرف وشحنة — لا تسجل فرق قياس مجهول كحق مؤكد؛ الاعتراف بحسب الأدلة والسياسة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11606",
    "name": "نقدية مقيدة وتأمين اعتمادات متداولة",
    "parent": "116",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 2
    },
    "description": "عند وجود قيد نقدي فعلي — ربط ببنك واعتماد وموعد فك القيد — فقط النقد المقيد الفعلي؛ قيمة الاعتماد الكاملة ليست أصلًا بمجرد فتحه.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11607",
    "name": "ذمم مدينة أخرى",
    "parent": "116",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 2
    },
    "description": "عند وجود حق محدد — دفتر حقوق بأطراف وأسباب مؤيدة — لا يستخدم كحساب فروق مجهولة؛ يفصل أي بند جوهري بطبيعته.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11608",
    "name": "تحويلات نقدية داخلية قيد التسوية",
    "parent": "116",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 2
    },
    "description": "اختياري عند اختلاف توقيت التحويل — مطابقة تحويل واحد بين وعاءين نقديين — وسيط مؤقت بمراجع متطابقة؛ لا يبقى نقد المصدر والوسيط والوجهة معًا.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11609",
    "name": "مخصص انخفاض الذمم المدينة الأخرى المتداولة",
    "parent": "116",
    "classification": "asset",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 2
    },
    "description": "عند انطباق انخفاض حق مالي — مقابل حق مالي محدد؛ يقابله 54015 — غير الذمم التجارية؛ يربط بالحق وأجله. لا يطبق آليًا على المقدمات أو الحقوق الضريبية.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "117",
    "name": "تكاليف اقتناء قيد التوزيع",
    "parent": "11",
    "classification": "asset",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "11701",
    "name": "تكاليف شحنات مؤهلة قيد التوزيع",
    "parent": "117",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 4
    },
    "description": "عند استخدام وسيط للشحنات — دفتر تكلفة الشحنة ثم توزيع على المخزون والتكلفة — شحن وتأمين وارد وجمارك غير مستردة وتخليص مؤهل مرة واحدة؛ التسوية تشمل المباع والمتبقي.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12",
    "name": "الأصول غير المتداولة",
    "parent": "1",
    "classification": "asset",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "121",
    "name": "الأصول الثابتة بالتكلفة",
    "parent": "12",
    "classification": "asset",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12101",
    "name": "أثاث وتجهيزات معارض ومستودعات",
    "parent": "121",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 9
    },
    "description": "عند وجود أصول — سجل أصول؛ تكلفة واقتناء وتصرف — يقابله مجمع 12201 ومصروف 54014؛ الأدوات المستهلكة لا ترسمل تلقائيًا.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12102",
    "name": "أجهزة ومعدات قياس وقص وتشغيل",
    "parent": "121",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 9
    },
    "description": "عند وجود أصول — سجل أصول ثابتة — لأجهزة التجارة والمحل؛ لا يعني تفعيل تصنيع. يقابله 12202.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12103",
    "name": "مركبات",
    "parent": "121",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 9
    },
    "description": "عند وجود مركبات — سجل مركبات وأصول — يقابله 12203؛ وقود وصيانة التشغيل مصروفان حسب طبيعتهما.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12104",
    "name": "تحسينات على مواقع مستأجرة",
    "parent": "121",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 9
    },
    "description": "عند وجود تحسينات مؤهلة — سجل تحسينات وعقود مواقع — شروط الرسملة والعمر حسب السياسة والعقد؛ يقابله 12204.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12105",
    "name": "أراضٍ مستخدمة في النشاط",
    "parent": "121",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 9
    },
    "description": "عند تملك أرض — سجل عقارات مستخدمة في النشاط — تفصل عن المباني؛ لا يفرض عليها إهلاك تلقائي. ليست محفظة عقارات استثمارية.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12106",
    "name": "مبانٍ مستخدمة في النشاط",
    "parent": "121",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 9
    },
    "description": "عند تملك مبانٍ — سجل مبانٍ ومكونات — يقابله 12206؛ فصل تكلفة الأرض ومكونات المبنى عند الحاجة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12107",
    "name": "تجهيزات وأصول قيد الإنشاء للاستخدام",
    "parent": "121",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 9
    },
    "description": "عند تجهيز أصل ذاتي الاستخدام — سجل مشروع رأسمالي ثم تحويل للأصل الجاهز — تجهيز محل/مستودع؛ ليس مخزون تصنيع. لا يبدأ الإهلاك قبل الجاهزية للاستخدام.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "122",
    "name": "مجمعات إهلاك وانخفاض الأصول الثابتة",
    "parent": "12",
    "classification": "asset",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12201",
    "name": "مجمع إهلاك الأثاث والتجهيزات",
    "parent": "122",
    "classification": "asset",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 9
    },
    "description": "مع الأصل المقابل — مقابل أصل؛ سجل الإهلاك — يخفض 12101؛ لا يعرض ضمن الالتزامات.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12202",
    "name": "مجمع إهلاك الأجهزة والمعدات",
    "parent": "122",
    "classification": "asset",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 9
    },
    "description": "مع الأصل المقابل — مقابل أصل؛ سجل الإهلاك — يخفض 12102؛ ربط بالفئة والأصل.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12203",
    "name": "مجمع إهلاك المركبات",
    "parent": "122",
    "classification": "asset",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 9
    },
    "description": "مع الأصل المقابل — مقابل أصل؛ سجل الإهلاك — يخفض 12103.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12204",
    "name": "مجمع إهلاك تحسينات المواقع المستأجرة",
    "parent": "122",
    "classification": "asset",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 9
    },
    "description": "مع الأصل المقابل — مقابل أصل؛ سجل الإهلاك — يخفض 12104 وفق العمر المعتمد.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12206",
    "name": "مجمع إهلاك المباني",
    "parent": "122",
    "classification": "asset",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 9
    },
    "description": "مع الأصل المقابل — مقابل أصل؛ سجل الإهلاك — يخفض 12106؛ الأرض مفصولة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12209",
    "name": "مجمع انخفاض قيمة الأصول الثابتة",
    "parent": "122",
    "classification": "asset",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 9
    },
    "description": "عند الاعتراف بانخفاض — مقابل أصل؛ تقييم انخفاض حسب الأصل — يفصل عن الإهلاك؛ يقابله 57004، وتراعى معالجة الفئة وسياسة القياس.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "123",
    "name": "حقوق وودائع طويلة الأجل",
    "parent": "12",
    "classification": "asset",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12301",
    "name": "مبالغ مستحقة من المالك أو الشركاء غير متداولة",
    "parent": "123",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 12
    },
    "description": "عند وجود حق طويل الأجل — طرف ذو علاقة؛ عقد وجدول استحقاق — التصنيف حسب الاستحقاق والإطار؛ لا يصبح الدين غير متداول لمجرد تأخر تحصيله.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12302",
    "name": "تأمينات وودائع مستردة غير متداولة",
    "parent": "123",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 12
    },
    "description": "عند وجود وديعة طويلة — دفتر ودائع وعقود — يعاد تصنيف الجزء المتداول حسب شروطه وتاريخ التقرير.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12303",
    "name": "دفعات مقدمة لاقتناء أصول ثابتة",
    "parent": "123",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 12
    },
    "description": "عند دفع مقدم أصل — عقد شراء أصل وتسوية — تفصل عن مقدمات شراء البضاعة؛ يعرض الأجل وفق طبيعة الحق والإطار.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12304",
    "name": "نقدية مقيدة وتأمين اعتمادات غير متداولة",
    "parent": "123",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 12
    },
    "description": "عند قيد نقدي طويل — ربط ببنك وسبب القيد ومدته — تعرض منفصلة عن النقد المتاح؛ يراجع الأجل عند التقرير.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12305",
    "name": "مصروفات مدفوعة مقدمًا غير متداولة",
    "parent": "123",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 12
    },
    "description": "عند وجود جزء مقدم طويل — جدول استنفاد مصروفات مقدمًا — للجزء غير المتداول بحسب الإطار؛ المتداول في 11402. لا تكرر معالجة حق الاستخدام.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12309",
    "name": "مخصص انخفاض حقوق مالية أخرى غير متداولة",
    "parent": "123",
    "classification": "asset",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 12
    },
    "description": "عند انطباق انخفاض حق مالي — مقابل حق مالي محدد؛ يقابله 54015 — يربط بالحق وأجله حسب نطاق الانخفاض؛ لا يطرح من العملاء أو المقدمات تلقائيًا.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "124",
    "name": "أصول غير ملموسة ومقابلاتها",
    "parent": "12",
    "classification": "asset",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12401",
    "name": "برمجيات وتراخيص مقتناة مرسملة",
    "parent": "124",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 10
    },
    "description": "عند استيفاء شروط الأصل — سجل أصل غير ملموس — اشتراك الخدمة المعتاد مصروف؛ لا يرسمل لمجرد تسميته ترخيصًا.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12408",
    "name": "مجمع إطفاء البرمجيات والتراخيص",
    "parent": "124",
    "classification": "asset",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 10
    },
    "description": "مع الأصل المقابل — مقابل أصل؛ جدول إطفاء — يخفض 12401؛ يقابله 54016.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12409",
    "name": "مجمع انخفاض الأصول غير الملموسة",
    "parent": "124",
    "classification": "asset",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 10
    },
    "description": "عند الاعتراف بانخفاض — مقابل أصل؛ تقييم انخفاض — يخفض 12401 دون تكرار الإطفاء؛ يقابله 57004.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "125",
    "name": "أصول حق الاستخدام ومقابلاتها",
    "parent": "12",
    "classification": "asset",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12501",
    "name": "أصول حق استخدام مواقع ومعدات",
    "parent": "125",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 11
    },
    "description": "عند تطبيق معالجة حق الاستخدام — عقد إيجار؛ ربط بالتزام 21504 و22103 — مشروط بالإطار والعقد والإعفاءات؛ لا يكرر الأصل نفسه ضمن إيجار مصروف.",
    "ref_function": null,
    "module": "rent"
  },
  {
    "code": "12508",
    "name": "مجمع إهلاك أصول حق الاستخدام",
    "parent": "125",
    "classification": "asset",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 11
    },
    "description": "مع حق الاستخدام — مقابل أصل؛ جدول حق الاستخدام — يقابله 54017.",
    "ref_function": null,
    "module": "rent"
  },
  {
    "code": "12509",
    "name": "مجمع انخفاض أصول حق الاستخدام",
    "parent": "125",
    "classification": "asset",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 11
    },
    "description": "عند الاعتراف بانخفاض — مقابل أصل؛ تقييم انخفاض — يقابله 57004 وفق السياسة.",
    "ref_function": null,
    "module": "rent"
  },
  {
    "code": "126",
    "name": "أصول ضريبية مؤجلة",
    "parent": "12",
    "classification": "asset",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "12601",
    "name": "أصول ضريبة دخل مؤجلة",
    "parent": "126",
    "classification": "asset",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 12
    },
    "description": "عند انطباق الإطار والضريبة — فروق مؤقتة وضوابط اعتراف مستقلة — إضافة مشروطة؛ لا تساوي ضريبة مدخلات أو دفعة ضريبة مقدمة. يقابلها 56003 عند النتيجة.",
    "ref_function": null,
    "module": "deferred_tax"
  },
  {
    "code": "2",
    "name": "الالتزامات",
    "parent": null,
    "classification": "liability",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21",
    "name": "الالتزامات المتداولة",
    "parent": "2",
    "classification": "liability",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "211",
    "name": "الذمم التجارية الدائنة",
    "parent": "21",
    "classification": "liability",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21101",
    "name": "الموردين",
    "parent": "211",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 13
    },
    "description": "أساسي — فواتير الموردين والسداد؛ دفتر موردين — الرصيد يطابق الدفتر المساعد؛ محلي/خارجي والعملة تفاصيل طرف وعملية.",
    "ref_function": "trade_payables",
    "module": null
  },
  {
    "code": "212",
    "name": "مصروفات ومبالغ مستحقة",
    "parent": "21",
    "classification": "liability",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21201",
    "name": "مصروفات تشغيل مستحقة",
    "parent": "212",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 14
    },
    "description": "عند استحقاق مصروف تشغيل — استحقاق مصروف قبل السداد أو الفاتورة — إثبات الالتزام وتسويته يمنع تكرار المصروف عند وصول الفاتورة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21202",
    "name": "رواتب وأجور مستحقة",
    "parent": "212",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 14
    },
    "description": "عند وجود موظفين — دفتر رواتب ومستحقات موظفين — يفصل الصافي المستحق عن الاستقطاعات والمنافع الأخرى.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21203",
    "name": "استقطاعات وتأمينات وجهات مستحقة",
    "parent": "212",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 14
    },
    "description": "عند الانطباق — دفتر رواتب وجهات نظامية — حسب نوع الاستقطاع والجهة؛ لا يخلط مع تكلفة صاحب العمل.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21204",
    "name": "عمولات بيع مستحقة",
    "parent": "212",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 14
    },
    "description": "عند تشغيل العمولات — دفتر مندوبين وشروط عمولة — تثبت عند تحقق الاستحقاق؛ ربط بالمرتجعات وفق سياسة العمولة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21205",
    "name": "منافع موظفين مستحقة متداولة",
    "parent": "212",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 14
    },
    "description": "عند وجود التزام متداول — إجازات ومنافع وتسويات حسب السياسة — فصل الجزء المتداول عن 22202؛ لا يثبت كامل الالتزام مرتين.",
    "ref_function": null,
    "module": "benefits"
  },
  {
    "code": "21206",
    "name": "تكاليف تمويل مستحقة متداولة",
    "parent": "212",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 14
    },
    "description": "عند فصل استحقاق التمويل — تسوية تكلفة تمويل مستحقة؛ جدول تمويل — لا يستخدم للمبلغ نفسه إذا كان مدرجًا ضمن القيمة الدفترية للتمويل أو التزام الإيجار.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "213",
    "name": "دفعات العملاء والتزامات تجارية أخرى",
    "parent": "21",
    "classification": "liability",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21301",
    "name": "دفعات مقدمة من العملاء",
    "parent": "213",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 17
    },
    "description": "عند قبض مقدم عميل — دفتر عملاء وتسوية مع الفاتورة — المبلغ المقبوض قبل استحقاق الإيراد لا يصبح مبيعات تلقائيًا؛ أثر الضريبة بحسب نظامها.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21302",
    "name": "مبالغ واجبة الرد للعملاء",
    "parent": "213",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 17
    },
    "description": "عند وجود التزام رد — دفتر عميل ومرتجع أو حق رد مؤيد — تفصل عند الحاجة؛ لا تتكرر مع رصيد دائن للعميل عن الحق نفسه.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21303",
    "name": "مستحقات أصحاب بضاعة الغير",
    "parent": "213",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 17
    },
    "description": "عند العمل بصفة وكيل — عقد وكالة؛ تسويات أصحاب البضاعة — يثبت الالتزام عند تحقق شروط البيع/التحصيل والتسوية بالعقد؛ مجرد استلام بضاعة الغير لا ينشئه.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "214",
    "name": "التزامات ضريبية وزكوية متداولة",
    "parent": "21",
    "classification": "liability",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21401",
    "name": "ضريبة قيمة مضافة على المخرجات",
    "parent": "214",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 15
    },
    "description": "حسب الملف الضريبي — ضريبة المبيعات والدفعات حيث تنطبق — المعدلات والفئات من إعدادات المنشأة والعملية؛ لا معدل ثابت داخل الحساب.",
    "ref_function": "output_vat",
    "module": null
  },
  {
    "code": "21402",
    "name": "ضريبة قيمة مضافة واجبة السداد بعد التسوية",
    "parent": "214",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 15
    },
    "description": "حسب الملف الضريبي — إقرار وتسوية ثم سداد للجهة — لا يجمع مع المخرجات عن الرصيد نفسه بعد التسوية؛ الصافي وفق الحق النظامي.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21403",
    "name": "زكاة مستحقة",
    "parent": "214",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 15
    },
    "description": "عند انطباق الزكاة — ربط بوعاء وتسوية ومصروف زكاة — ليست إعدادًا واحدًا لكل العملاء؛ تراعى المنشأة وملكيتها والجهة المختصة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21404",
    "name": "ضريبة دخل مستحقة",
    "parent": "214",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 15
    },
    "description": "عند انطباق ضريبة الدخل — ربط بتسوية ومصروف ضريبة دخل حالية — تفصل عن ضريبة القيمة المضافة والزكاة؛ قد تجتمع أنواع بحسب ملف المنشأة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21405",
    "name": "ضريبة استقطاع مستحقة",
    "parent": "214",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 15
    },
    "description": "عند انطباق الاستقطاع — دفتر جهات ومدفوعات خاضعة للاستقطاع — التزام مستقل وفق نوع المعاملة؛ لا يعامل كضريبة مخرجات.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "215",
    "name": "تمويلات والتزامات إيجار متداولة",
    "parent": "21",
    "classification": "liability",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21501",
    "name": "قروض وتمويلات خارجية متداولة",
    "parent": "215",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 16
    },
    "description": "عند وجود تمويل — جدول تمويل؛ الجزء المستحق المتداول — يشمل الجزء المتداول من قرض طويل دون تكراره؛ فصل الأصل عن كلفة التمويل.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21502",
    "name": "قروض ومبالغ مستحقة للمالك أو الشركاء متداولة",
    "parent": "215",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 16
    },
    "description": "عند وجود التزام للمالك — طرف ذو علاقة؛ عقود واستحقاق — قرض المالك التزام؛ رأس المال المعتمد 31001. لا حساب مالك مختلط.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21503",
    "name": "تسهيلات سحب بنكي على المكشوف",
    "parent": "215",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 16
    },
    "description": "عند وجود تسهيل فعلي — عقد تسهيل ومطابقة البنك — ليس كل رصيد بنك دائن تسهيلًا؛ لا تعالج الفروق آليًا دون تحقق.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21504",
    "name": "التزامات إيجار متداولة",
    "parent": "215",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 16
    },
    "description": "مع معالجة حق الاستخدام — جدول عقد الإيجار؛ جزء متداول — يقابله الجزء غير المتداول 22103؛ دفعة واحدة لا تثبت إيجارًا وفائدة وأصلًا مرتين.",
    "ref_function": null,
    "module": "rent"
  },
  {
    "code": "216",
    "name": "التزامات أخرى متداولة",
    "parent": "21",
    "classification": "liability",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21601",
    "name": "تأمينات وودائع مستلمة قابلة للرد متداولة",
    "parent": "216",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 14
    },
    "description": "عند وجود وديعة مستلمة — دفتر طرف وعقد وموعد رد — ليست إيرادًا عند استلامها؛ يفصل الطويل في 22201.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21602",
    "name": "توزيعات أرباح معتمدة واجبة الدفع",
    "parent": "216",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 14
    },
    "description": "عند اعتماد توزيع واجب الدفع — سجل ملاك وقرار توزيع — التوزيع خارج المصروفات؛ يثبت الالتزام عند تحقق شروطه وفق الكيان.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21603",
    "name": "مخصصات التزامات تعاقدية متداولة",
    "parent": "216",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 14
    },
    "description": "عند تحقق شروط مخصص متداول — عقد وتقييم؛ جزء متداول من التزام محدد — يفصل عن 22203؛ المقابل قد يكون تكلفة أصل مؤهل أو مصروفًا بحسب أصل الالتزام.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21604",
    "name": "ذمم دائنة أخرى",
    "parent": "216",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 14
    },
    "description": "عند وجود التزام متداول محدد — دفتر أطراف؛ طرف وسبب واستحقاق ومستند — للالتزامات المتداولة التي لا يناسبها حساب محدد؛ لا يكرر الموردين أو الرواتب أو الضرائب أو التمويل، ولا يجمع فروقًا مجهولة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "217",
    "name": "بضاعة مستلمة غير مفوترة",
    "parent": "21",
    "classification": "liability",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "21701",
    "name": "استلام مخزون غير مفوتر",
    "parent": "217",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 13
    },
    "description": "عند فصل الاستلام والفاتورة — مطابقة أمر شراء واستلام وفاتورة — يثبت المخزون مرة واحدة؛ تسوية الوسيط عند الفاتورة دون شراء مكرر.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "22",
    "name": "الالتزامات غير المتداولة",
    "parent": "2",
    "classification": "liability",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "221",
    "name": "تمويلات والتزامات إيجار غير متداولة",
    "parent": "22",
    "classification": "liability",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "22101",
    "name": "قروض وتمويلات خارجية غير متداولة",
    "parent": "221",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 19
    },
    "description": "عند وجود تمويل طويل — جدول تمويل؛ جزء غير متداول — تصنيف حسب الشروط والإطار وتاريخ التقرير؛ الجزء المتداول 21501.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "22102",
    "name": "قروض ومبالغ مستحقة للمالك أو الشركاء غير متداولة",
    "parent": "221",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 19
    },
    "description": "عند وجود التزام طويل — طرف ذو علاقة؛ عقد وجدول استحقاق — التزام وليس حقوق ملكية لمجرد أن الدائن مالك.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "22103",
    "name": "التزامات إيجار غير متداولة",
    "parent": "221",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 19
    },
    "description": "مع معالجة حق الاستخدام — جدول عقد الإيجار؛ جزء غير متداول — لا يعاد تحميل كامل الدفعة كمصروف إيجار؛ يقابله 21504.",
    "ref_function": null,
    "module": "rent"
  },
  {
    "code": "222",
    "name": "التزامات أخرى غير متداولة",
    "parent": "22",
    "classification": "liability",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "22201",
    "name": "تأمينات وودائع مستلمة غير متداولة",
    "parent": "222",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 21
    },
    "description": "عند وجود التزام طويل — دفتر عقود وأطراف — للجزء غير المتداول فقط.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "22202",
    "name": "التزامات منافع موظفين غير متداولة",
    "parent": "222",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 20
    },
    "description": "عند وجود التزام طويل — جدول منافع وتقييم وفق الإطار — مثل نهاية الخدمة بحسب المعالجة المعتمدة؛ الجزء المتداول في 21205.",
    "ref_function": null,
    "module": "benefits"
  },
  {
    "code": "22203",
    "name": "مخصصات التزامات تعاقدية غير متداولة",
    "parent": "222",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 21
    },
    "description": "عند تحقق شروط المخصص — عقد وتقدير التزام مؤيد — مثل إعادة موقع؛ الجزء المتداول 21603. المقابل قد يضاف لأصل مؤهل؛ ليس احتياطي ملكية.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "223",
    "name": "التزامات ضريبية مؤجلة",
    "parent": "22",
    "classification": "liability",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "22301",
    "name": "التزامات ضريبة دخل مؤجلة",
    "parent": "223",
    "classification": "liability",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 21
    },
    "description": "عند انطباق الإطار والضريبة — فروق مؤقتة معترف بها — فصل عن الضريبة الجارية؛ أثرها قد يكون في النتيجة أو خارجها حسب أصل العملية.",
    "ref_function": null,
    "module": "deferred_tax"
  },
  {
    "code": "3",
    "name": "حقوق الملكية",
    "parent": null,
    "classification": "equity",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "31",
    "name": "رأس المال والمساهمات",
    "parent": "3",
    "classification": "equity",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "31001",
    "name": "رأس مال المالك أو الشركاء",
    "parent": "31",
    "classification": "equity",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 22
    },
    "description": "أساسي — سجل ملاك ومساهمات معتمدة — التفصيل حسب الملاك في سجل مساعد أو تفريع مقصود؛ قروضهم ليست رأس مال تلقائيًا.",
    "ref_function": "capital",
    "module": null
  },
  {
    "code": "31002",
    "name": "مساهمات رأسمالية إضافية مصنفة ضمن الحقوق",
    "parent": "31",
    "classification": "equity",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 22
    },
    "description": "حسب الكيان والمستند — مساهمة ملكية إضافية موثقة — تفصل عن رأس المال المسجل والاحتياطيات؛ لا يوجد التزام رد يجعلها تمويلًا.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "32",
    "name": "النتائج المتراكمة",
    "parent": "3",
    "classification": "equity",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "32001",
    "name": "أرباح مبقاة أو خسائر متراكمة",
    "parent": "32",
    "classification": "equity",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 24
    },
    "description": "أساسي — رصيد نتائج الفترات المقفلة — قد يكون مدينًا عند الخسائر. نتيجة الفترة الجارية تستخرج من الإيرادات والمصروفات دون تكرارها.",
    "ref_function": "retained_earnings",
    "module": null
  },
  {
    "code": "33",
    "name": "الاحتياطيات وعناصر حقوق أخرى",
    "parent": "3",
    "classification": "equity",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "33001",
    "name": "احتياطيات نظامية أو تعاقدية من الأرباح",
    "parent": "33",
    "classification": "equity",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 23
    },
    "description": "حسب الكيان والمتطلبات — تحويلات معتمدة داخل حقوق الملكية — لا تفرض نسبة أو حساب نظامي واحد على جميع الكيانات؛ يجوز التفريع حسب نوع الاحتياطي.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "33002",
    "name": "احتياطي إعادة قياس منافع الموظفين",
    "parent": "33",
    "classification": "equity",
    "is_group": false,
    "nature": "credit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 26
    },
    "description": "عند انطباق الإطار والمعالجة — عنصر حقوق خارج الربح أو الخسارة عند وجوبه — قد يكون مدينًا؛ لا يستخدم لتجاوز مصروفات الرواتب. ينشط مع معالجة منافع ملائمة.",
    "ref_function": null,
    "module": "benefits"
  },
  {
    "code": "34",
    "name": "مسحوبات وتوزيعات الملاك",
    "parent": "3",
    "classification": "equity",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "34001",
    "name": "مسحوبات المالك المخفضة لحقوقه",
    "parent": "34",
    "classification": "equity",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 25
    },
    "description": "حسب الكيان وطبيعة العملية — حركة حقوق ملكية خارج النتيجة — ليست مصروفًا؛ لا تستخدم بدل قرض حقيقي مستحق على المالك. قد تمنع/تعالج بشكل مختلف للشركات.",
    "ref_function": "owner_drawings",
    "module": null
  },
  {
    "code": "34002",
    "name": "توزيعات أرباح معتمدة مخفضة للحقوق",
    "parent": "34",
    "classification": "equity",
    "is_group": false,
    "nature": "debit",
    "closing": "permanent",
    "presentation": {
      "type": "fixed",
      "line": 25
    },
    "description": "عند اعتماد توزيع — حركة حقوق؛ تسوية مع 21602 أو النتائج — بديل مرحلي عن الخصم المباشر من الأرباح المبقاة؛ تختار سياسة واحدة لمنع تكرار التخفيض.",
    "ref_function": "dividends",
    "module": null
  },
  {
    "code": "4",
    "name": "الإيرادات والمكاسب",
    "parent": null,
    "classification": "revenue",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "41",
    "name": "مبيعات البضاعة",
    "parent": "4",
    "classification": "revenue",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "41001",
    "name": "مبيعات الأقمشة",
    "parent": "41",
    "classification": "revenue",
    "is_group": false,
    "nature": "credit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 27
    },
    "description": "أساسي — إيراد بيع؛ فرع وقناة وصنف وفاتورة — الجملة والتجزئة ونقد/آجل أبعاد؛ لا مبيعات داخلية بين فروع المنشأة نفسها.",
    "ref_function": "sales",
    "module": null
  },
  {
    "code": "41002",
    "name": "مبيعات المستلزمات",
    "parent": "41",
    "classification": "revenue",
    "is_group": false,
    "nature": "credit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 27
    },
    "description": "عند بيع المستلزمات — إيراد بيع المستلزمات؛ ربط بـ11302 و51002 — تفعّل الدورة كاملة عند النشاط؛ لا فصل إيراد دون تكلفته.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "42",
    "name": "حسابات مقابلة لإيرادات البضاعة",
    "parent": "4",
    "classification": "revenue",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "42001",
    "name": "مردودات مبيعات الأقمشة",
    "parent": "42",
    "classification": "revenue",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 27
    },
    "description": "أساسي — مقابل إيراد؛ ربط بفاتورة أصلية — الصافي يعكس صافي الإيراد؛ الإجمالي يعكس المردود وحصة الخصم منفصلين. صلاحية المخزون تفحص.",
    "ref_function": "sales_returns",
    "module": null
  },
  {
    "code": "42002",
    "name": "خصومات وحسومات مبيعات الأقمشة",
    "parent": "42",
    "classification": "revenue",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 27
    },
    "description": "للإجمالي أو حسم لاحق — مقابل إيراد وفق سياسة الخصومات — يجوز لحسم جودة لاحق موثق ولو كان الأصل صافيًا؛ لا يكرر خصمًا مضمنًا سابقًا.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "42003",
    "name": "مردودات مبيعات المستلزمات",
    "parent": "42",
    "classification": "revenue",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 27
    },
    "description": "مع بيع المستلزمات — مقابل إيراد المستلزمات — الصافي يعكس صافي الإيراد؛ الإجمالي يفصل المردود وحصة الخصم. تعكس التكلفة بحسب حالة المرتجع.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "42004",
    "name": "خصومات وحسومات مبيعات المستلزمات",
    "parent": "42",
    "classification": "revenue",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 27
    },
    "description": "مع المستلزمات وحسم مناسب — مقابل إيراد المستلزمات — للإجمالي أو حسم لاحق موثق؛ لا يعيد خصمًا سبق تضمينه في صافي الإيراد.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "43",
    "name": "خدمات وعمولات تجارية",
    "parent": "4",
    "classification": "revenue",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "43001",
    "name": "إيراد قص أو تجهيز تجاري مستقل",
    "parent": "43",
    "classification": "revenue",
    "is_group": false,
    "nature": "credit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 32
    },
    "description": "عند تقديم خدمة بمقابل مستقل — خدمة فعلية؛ عقد وفاتورة وفرع — قماش العميل المستلم للقص لا يضاف لمخزوننا المملوك. الخدمة ضمن التجارة المعتمدة دون تصنيع.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "43002",
    "name": "إيراد توصيل مقدم لحساب المنشأة",
    "parent": "43",
    "classification": "revenue",
    "is_group": false,
    "nature": "credit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 32
    },
    "description": "عند تقديم توصيل كأصيل — خدمة توصيل فعلية؛ تقييم صفة مقدم الخدمة — تحصيل قيمة لناقل بصفة وكيل لا يجعل كاملها إيرادًا للمنشأة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "43003",
    "name": "عمولات بيع بضاعة الغير بصفة وكيل",
    "parent": "43",
    "classification": "revenue",
    "is_group": false,
    "nature": "credit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 32
    },
    "description": "عند وجود عقد وكالة — إيراد العمولة المستحقة فقط وفق العلاقة — لا تسجل قيمة البضاعة كاملة وعمولتها إيرادين لنفس الوكالة؛ ربط بـ21303.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "43009",
    "name": "مردودات وحسومات الخدمات والعمولات",
    "parent": "43",
    "classification": "revenue",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 32
    },
    "description": "مع الخدمات ذات الصلة — مقابل إيراد؛ تفصيل فئة الخدمة بالدفتر — يحافظ على مصدر الإيراد؛ الخصم يثبت بالصافي أو بالمقابل مرة واحدة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "44",
    "name": "إيرادات ومكاسب أخرى محددة المصدر",
    "parent": "4",
    "classification": "revenue",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "44001",
    "name": "مكاسب التخلص من أصول غير متداولة",
    "parent": "44",
    "classification": "revenue",
    "is_group": false,
    "nature": "credit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 33
    },
    "description": "عند التخلص من أصل — صافي مكسب تصرف؛ سجل أصل ومستند بيع — البيع يلغي الأصل ومجمعاته؛ ليس كامل المتحصل إيراد مبيعات أقمشة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "44002",
    "name": "مكاسب فروق عملة",
    "parent": "44",
    "classification": "revenue",
    "is_group": false,
    "nature": "credit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 33
    },
    "description": "عند دعم العملات الأجنبية — تسويات وترجمة نقدية؛ مصدر العملية والعملة — بند العرض يحدد حسب الإطار وطبيعة العملية؛ لا تحمل تلقائيًا على المخزون.",
    "ref_function": null,
    "module": "fx"
  },
  {
    "code": "44003",
    "name": "زيادات صندوق معترف بها بعد التحقيق",
    "parent": "44",
    "classification": "revenue",
    "is_group": false,
    "nature": "credit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 33
    },
    "description": "عند وجود زيادة محققة — محضر مطابقة وسبب ومعالجة مؤيدة — المبالغ المجهولة قد تمثل التزامًا؛ لا يسجل كل فرق فورًا كمكسب.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "44004",
    "name": "تعويضات ومكاسب أخرى مؤيدة",
    "parent": "44",
    "classification": "revenue",
    "is_group": false,
    "nature": "credit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 33
    },
    "description": "عند تحقق مصدر معترف به — مصدر تعويض وعقد/مستند مؤيد — لا يستخدم لتسوية فروق مجهولة أو خصومات شراء تخفض التكلفة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5",
    "name": "التكاليف والمصروفات والخسائر",
    "parent": null,
    "classification": "expense",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "51",
    "name": "تكلفة المبيعات",
    "parent": "5",
    "classification": "expense",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "51001",
    "name": "تكلفة الأقمشة المباعة",
    "parent": "51",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 28
    },
    "description": "أساسي — تكلفة حركة بيع؛ فرع البيع والفاتورة والصنف — تخرج من تكلفة المخزون مع البيع؛ مردود البيع يعكس الأصل المناسب بالتكلفة الصحيحة.",
    "ref_function": "cogs",
    "module": null
  },
  {
    "code": "51002",
    "name": "تكلفة المستلزمات المباعة",
    "parent": "51",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 28
    },
    "description": "مع بيع المستلزمات — تكلفة مخزون المستلزمات؛ ربط بالمبيعات — الجرد مستمر؛ لا تضف مصروف مشتريات يكرر هذه التكلفة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "51003",
    "name": "تكلفة الخدمات التجارية المباشرة",
    "parent": "51",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 28
    },
    "description": "مع تقديم خدمات مستقلة — تكلفة خدمة فعلية قابلة للإسناد — توصيل يباع كخدمة مستقلة قد تحمل تكلفته هنا؛ توزيع البضاعة 53001. تكلفة الحركة تسجل مرة واحدة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "52",
    "name": "خسائر وانخفاض المخزون",
    "parent": "5",
    "classification": "expense",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "52001",
    "name": "عجز وفاقد وتلف مخزون معتمد",
    "parent": "52",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 29
    },
    "description": "أساسي — حركة جرد أو إتلاف مؤيدة؛ كمية وتكلفة — البواقي القابلة للبيع ليست فاقدًا؛ فرق القياس يحقق قبل اعتماده. العينات الدعائية 53006.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "52002",
    "name": "خسائر انخفاض قيمة المخزون",
    "parent": "52",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 29
    },
    "description": "حسب سياسة المخزون — تقييم قيمة؛ يقابله 11309 — دون تغيير الكمية؛ العكس عند جوازه في الحساب المناسب وبحد المعالجة السابقة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "53",
    "name": "مصروفات البيع والتوزيع",
    "parent": "5",
    "classification": "expense",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "53001",
    "name": "توصيل وتوزيع للعملاء",
    "parent": "53",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 30
    },
    "description": "عند تحمل مصروف توصيل — مصروف توزيع؛ فرع وقناة وشحنة خروج — لتوزيع البضاعة؛ تكلفة خدمة توصيل مستقلة قد تربط بـ51003. يفصل عن الشحن الوارد؛ بلا تكرار.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "53002",
    "name": "عمولات بيع ومندوبين",
    "parent": "53",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 30
    },
    "description": "عند تشغيل العمولات — احتساب عمولة؛ مندوب وفرع؛ يقابله 21204 — تراعى شروط الاستحقاق والمرتجعات؛ لا يكرر ضمن إجمالي الرواتب.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "53003",
    "name": "تسويق وإعلان",
    "parent": "53",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 30
    },
    "description": "عند حدوث المصروف — مصروف بيع؛ حملة وقناة وفرع — لا يشمل عينات مخزون مخرجة مرة أخرى تحت الفاقد.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "53004",
    "name": "تغليف وتعبئة للبيع والتسليم",
    "parent": "53",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 30
    },
    "description": "عند حدوث المصروف — مواد وخدمة تغليف بيعي — يفصل عن تجهيز مؤهل لإحضار البضاعة لحالتها وموقعها؛ لا يحمل مرتين.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "53005",
    "name": "رسوم بطاقات وبوابات تحصيل",
    "parent": "53",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 30
    },
    "description": "مع جهات الدفع — مطابقة تسوية مقدم الدفع؛ يقابله 11604 — يشمل رسم البطاقة ولو استقطعه البنك؛ الخدمة البنكية الأخرى 54012. الضريبة حسب المستند.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "53006",
    "name": "عينات أقمشة مستهلكة للدعاية",
    "parent": "53",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 30
    },
    "description": "عند استهلاك عينات — صرف مخزون بالتكلفة؛ حملة أو عميل — عينات عرض قابلة للبيع تبقى مخزونًا إلى تحقق استهلاكها؛ ليست بسعر البيع.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "53007",
    "name": "رسوم منصات وقنوات بيع",
    "parent": "53",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 30
    },
    "description": "عند وجود منصة — مصروف قناة بيع ومستند عمولة — يربط الرسم بحسب وظيفته مرة واحدة؛ لا يكرر بين 53005 أو54004. لا حساب لكل منصة إلزاميًا.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54",
    "name": "مصروفات التشغيل والإدارة",
    "parent": "5",
    "classification": "expense",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54001",
    "name": "إيجارات مصروفة",
    "parent": "54",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "حسب العقود والإطار — مصروف إيجار؛ موقع وفترة استحقاق — للإيجار المعالج مصروفًا فقط؛ لا تكرر دفعات عقد حق الاستخدام مصروفًا كاملًا.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54002",
    "name": "رواتب وأجور ومنافع موظفين",
    "parent": "54",
    "classification": "expense",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة؛ الربط التشغيلي على حساب حركة مناسب من الأبناء — للتجميع فقط؛ لا ترحيل مباشر. الفصل الوظيفي للمعرض والمستودع والإدارة؛ لا يكرر ما حمل مباشرة على خدمة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400201",
    "name": "رواتب وأجور",
    "parent": "54002",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند وجود موظفين — دفتر رواتب؛ موظف وفرع ووظيفة — إجمالي الأجر المستحق؛ الاستقطاعات التزامات ولا تضاف تكلفة مرة ثانية. يفصل ما يثبت في البدلات والإضافي.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400202",
    "name": "بدلات العاملين",
    "parent": "54002",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند استحقاق بدلات — بدلات سكن وانتقال وغيرها؛ موظف وفترة — البدل المسجل هنا لا يكرر ضمن الرواتب أو تكلفة خدمة مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400203",
    "name": "أجور إضافية ومكافآت",
    "parent": "54002",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند استحقاق إضافي أو مكافأة — دفتر رواتب واعتماد؛ موظف وفترة — عمولات المبيعات تحت 53002؛ لا تكرر ضمن هذا الحساب أو إجمالي الأجر.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400204",
    "name": "حصة المنشأة من التأمينات الاجتماعية",
    "parent": "54002",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند انطباق اشتراكات المنشأة — مصروف حصة المنشأة؛ ربط بـ21203 — حصة الموظف المستقطعة ليست مصروفًا إضافيًا. النسب من إعدادات الرواتب السارية لكل حالة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400205",
    "name": "التأمين الطبي للعاملين",
    "parent": "54002",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند وجود تغطية طبية — وثيقة تأمين وفترة تغطية؛ موظفون ومستفيدون — يحمل ما يخص الفترة؛ غير المستنفد مقدم في 11402 أو12305. لا يكرر ضمن 54006.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400206",
    "name": "تذاكر سفر العاملين المستحقة",
    "parent": "54002",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند الاستحقاق بالنظام أو العقد — موظف وعقد واستحقاق وتذكرة — لتذاكر العاملين المستحقة؛ سفر مهام العمل تحت 54011. تسوية التزام سابق لا تعيد المصروف.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400207",
    "name": "مصروف منافع نهاية الخدمة",
    "parent": "54002",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند الاعتراف بمنافع نهاية الخدمة — مصروف الفترة؛ 21205 أو22202 حسب الأجل — سداد التزام سابق لا يكرر المصروف. إعادة القياس خارج النتيجة إلى33002 عند وجوبها، والتمويل يفصل عند انطباقه.",
    "ref_function": null,
    "module": "benefits"
  },
  {
    "code": "5400208",
    "name": "تدريب وتأهيل العاملين",
    "parent": "54002",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند حدوث تدريب أو تأهيل — دورة أو برنامج وموظف ومستند مؤيد — مصروف تشغيل بحسب الفترة؛ لا يكرر ضمن الأتعاب أو تكلفة الخدمة نفسها.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54003",
    "name": "كهرباء ومياه واتصالات",
    "parent": "54",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند حدوث المصروف — مصروف مرافق؛ موقع وفترة — يمكن تفريعه عند الحاجة دون فرض حساب لكل فرع.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54004",
    "name": "اشتراكات برمجية وخدمات إدارية",
    "parent": "54",
    "classification": "expense",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة؛ الربط التشغيلي على حساب حركة مناسب من الأبناء — للتجميع فقط؛ لا ترحيل مباشر. الاشتراك مصروف أو مقدم بحسب الفترة؛ لا يرسمل آليًا.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400401",
    "name": "اشتراكات منصات العمل والخدمات الحكومية",
    "parent": "54004",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند استخدام اشتراك منصة — اشتراكات مثل قوى ومقيم ومدد؛ خدمة وفترة — للاشتراك الخدمي؛ رسم الإقامة أو رخصة العمل إلى54018، ورسم الترخيص إلى54007. كل فاتورة تسجل مرة واحدة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400402",
    "name": "خدمات العنوان الوطني",
    "parent": "54004",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند وجود رسم خدمة — خدمة وعنوان منشأة وفترة — يحمل ما يخص الفترة؛ تفصيل الموقع بالفرع دون حساب مستقل لكل فرع.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400403",
    "name": "اشتراكات الفوترة والبرامج",
    "parent": "54004",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند استخدام اشتراك برمجي — خدمات فوترة وبرامج واستضافة إدارية؛ مورد وفترة — اشتراك خدمة يعالج مصروفًا أو مقدمًا؛ الأصل غير الملموس المؤهل في12401. رسوم قناة البيع تحت53007.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400404",
    "name": "خدمات إدارية وإلكترونية أخرى",
    "parent": "54004",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند وجود خدمة إدارية محددة — مصدر خدمة ومستند وفترة استفادة — لا يستخدم لفروق مجهولة. لا يكرر رسوم قناة بيع أو بوابة تحصيل أو خدمة مصنفة في حساب آخر.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54005",
    "name": "صيانة وإصلاحات",
    "parent": "54",
    "classification": "expense",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة؛ الربط التشغيلي على حساب حركة مناسب من الأبناء — للتجميع فقط؛ لا ترحيل مباشر. يفصل عن تحسينات تستوفي شروط الرسملة وعن تكلفة مخزون مؤهلة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400501",
    "name": "صيانة أنظمة السلامة",
    "parent": "54005",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند تحمل صيانة أنظمة السلامة — عقد صيانة وأصل أو موقع وفرع — للصيانة والإصلاح؛ الفحص الدوري المستقل 5401905، والرسم الحكومي5400705، والتجهيز المؤهل أصل.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400502",
    "name": "صيانة التكييف",
    "parent": "54005",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند تحمل صيانة التكييف — عقد أو أمر صيانة؛ موقع وفرع — مصروف الصيانة؛ اقتناء الجهاز أو التحسين المؤهل يعالج ضمن الأصل. لا يكرر الفحص أو الإصلاح نفسه.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400503",
    "name": "صيانة وإصلاحات أخرى",
    "parent": "54005",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند حدوث صيانة أو إصلاح — أصل أو موقع وغرض صيانة ومستند مؤيد — يشمل الصيانة التشغيلية الأخرى؛ يفصل التحسين المؤهل للرسملة، ولا تكرر تكلفة محملة على خدمة أو أصل.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54006",
    "name": "تأمينات مصروفة",
    "parent": "54",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند وجود تأمين — استنفاد وثائق تأمين خلال التغطية — يفصل عن تأمين شحنة وارد مؤهل وودائع مستردة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54007",
    "name": "تراخيص ورسوم حكومية تشغيلية",
    "parent": "54",
    "classification": "expense",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة؛ الربط التشغيلي على حساب حركة مناسب من الأبناء — للتجميع فقط؛ لا ترحيل مباشر. لا تشمل ضريبة قابلة للاسترداد أو جمارك محملة على مخزون.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400701",
    "name": "رسوم السجل التجاري والتأكيد السنوي",
    "parent": "54007",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند استحقاق رسم السجل أو التأكيد — منشأة ونوع معاملة وفترة — بحسب الأنظمة السارية؛ لا يفترض رسم سجل مستقل لكل فرع. الغرامات في57006.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400702",
    "name": "اشتراكات الغرفة التجارية",
    "parent": "54007",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند استحقاق اشتراك الغرفة — اشتراك وفترة استفادة ومستند — يحمل ما يخص الفترة؛ لا يكرر ضمن اشتراكات المنصات.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400703",
    "name": "رسوم الرخص البلدية",
    "parent": "54007",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند استحقاق رخصة بلدية — رخصة نشاط وموقع وفرع وفترة — للرسوم الأصلية؛ مخالفات البلدية في5700601. المقدم يوزع على فترة الاستفادة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400704",
    "name": "رسوم تراخيص اللوحات",
    "parent": "54007",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند استحقاق ترخيص لوحة — رخصة لوحة وموقع وفترة — رسم الترخيص منفصل عن شراء أو تركيب لوحة مؤهلة للرسملة وعن مخالفتها.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400705",
    "name": "رسوم تصاريح السلامة",
    "parent": "54007",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند انطباق تصريح سلامة — تصريح وجهة وموقع وفترة — للرسم؛ عقد الصيانة5400501 والفحص5401905. المعدات الثابتة المؤهلة في الأصول.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5400706",
    "name": "رسوم حكومية تشغيلية أخرى",
    "parent": "54007",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند وجود رسم تشغيل محدد — جهة ونوع رسم ومستند وفترة — غير رسوم العاملين والغرامات والودائع. الجمارك المؤهلة لتكلفة البضاعة لا تحمل هنا.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54008",
    "name": "أتعاب مهنية واستشارات",
    "parent": "54",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند حدوث المصروف — مصروف مهني موثق — ما يتبع اقتناء أصل أو عملية أخرى يعالج وفق شروطه دون تحميل مزدوج.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54009",
    "name": "مستهلكات ونظافة وقرطاسية",
    "parent": "54",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند حدوث المصروف — أدوات ومستهلكات تشغيلية — الأقمشة المعدة للبيع ليست مستهلكًا إداريًا؛ المواد طويلة العمر تراجع للرسملة. مواد النظافة هنا؛ خدمة النظافة في5401901 دون تكرار.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54010",
    "name": "وقود وتشغيل مركبات",
    "parent": "54",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند تشغيل مركبات — مركبة وفرع وغرض استخدام — مصروف التشغيل؛ ما يخص خدمة مباشرة يوزع مرة واحدة بحسب السياسة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54011",
    "name": "نقل وسفر ومصاريف أعمال",
    "parent": "54",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند حدوث المصروف — مهمة عمل ومستند مؤيد — الشحن الوارد المؤهل ليس مصروف سفر أو نقل تشغيليًا.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54012",
    "name": "رسوم خدمات بنكية",
    "parent": "54",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند حدوث رسوم — مطابقة حساب البنك ومستند الرسم — للخدمات البنكية الأخرى؛ رسم البطاقة في 53005 ولو استقطعه البنك. التمويل له معالجته.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54013",
    "name": "خسائر عجز صندوق معترف بها",
    "parent": "54",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند وجود عجز محقق — محضر مطابقة وإقرار معالجة — إذا نشأ حق قابل للتحصيل على طرف يعالج كحق؛ لا يستخدم لإخفاء فروق معلقة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54014",
    "name": "إهلاك الأصول الثابتة",
    "parent": "54",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "مع الأصول القابلة للإهلاك — سجل أصول وفئة وفرع ووظيفة — يرتبط بالمجمعات المناسبة؛ لا إهلاك تلقائي للأرض أو للأصل غير الجاهز.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54015",
    "name": "خسائر انخفاض الذمم والحقوق المالية",
    "parent": "54",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند انطباق تقييم انخفاض — تقييم أصل مالي؛ مقابل وأجل محددان — التجارية 11209؛ الحقوق الأخرى 11609 أو12309. لا يطبق آليًا على كل رصيد أصل مدين.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54016",
    "name": "إطفاء الأصول غير الملموسة",
    "parent": "54",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "مع أصل غير ملموس قابل للإطفاء — جدول إطفاء؛ يقابله 12408 — لا يكرر الاشتراك المصروف أو يطفئ أصلًا لا تنطبق عليه المعالجة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54017",
    "name": "إهلاك أصول حق الاستخدام",
    "parent": "54",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "مع معالجة حق الاستخدام — جدول عقد؛ يقابله 12508 — يفصل عن مصروف إيجار 54001 وعن تكلفة التمويل.",
    "ref_function": null,
    "module": "rent"
  },
  {
    "code": "54018",
    "name": "رسوم ومعاملات العاملين",
    "parent": "54",
    "classification": "expense",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة. تفعّل الحسابات التابعة بحسب الحاجة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5401801",
    "name": "رسوم الإقامات وتجديدها",
    "parent": "54018",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند استحقاق رسم إقامة — موظف ومعاملة وفترة استفادة — للرسوم التي تتحملها المنشأة؛ غرامات التأخير في5700602. يراعى المقدم واستحقاق الفترة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5401802",
    "name": "رسوم رخص العمل",
    "parent": "54018",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند استحقاق رسم رخصة عمل — موظف ورخصة وفترة — رسم الرخصة منفصل عن المقابل المالي إذا فصل في5401803؛ لا يكرر نفس المبلغ.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5401803",
    "name": "المقابل المالي للعمالة",
    "parent": "54018",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند انطباق المقابل المالي — موظف وفترة واستثناءات مطبقة — القيمة والإعفاءات بحسب الحالة والأنظمة السارية؛ لا مبلغ ثابت لكل العملاء.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5401804",
    "name": "مصروفات الاستقدام والتوظيف",
    "parent": "54018",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند تحمل استقدام أو توظيف — موظف أو مرشح وعقد ومستند — المقدم للوكالة يبقى حقًا حتى استحقاق الخدمة؛ يراعى عدم تكراره ضمن الأتعاب أو الرسوم الأخرى.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5401805",
    "name": "رسوم نقل الخدمات",
    "parent": "54018",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند تحمل نقل خدمات عامل — موظف ومعاملة نقل خدمات — للرسوم التي تتحملها المنشأة بحسب المعاملة؛ الغرامات تصنف مستقلة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5401806",
    "name": "رسوم تغيير المهنة",
    "parent": "54018",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند تحمل تغيير مهنة — موظف ومعاملة مؤيدة — رسوم المعاملة الأصلية؛ المخالفة ليست رسم تغيير مهنة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5401807",
    "name": "رسوم التأشيرات والخروج والعودة",
    "parent": "54018",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند تحمل رسوم تأشيرة — موظف ونوع تأشيرة ومعاملة — للرسوم المستحقة على المنشأة؛ قيمة تذكرة السفر في5400206 أو54011 بحسب الغرض.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54019",
    "name": "خدمات تشغيل المحلات والمستودعات",
    "parent": "54",
    "classification": "expense",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة. تفعّل الحسابات التابعة بحسب الحاجة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5401901",
    "name": "خدمات النظافة",
    "parent": "54019",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند وجود خدمة نظافة — عقد أو خدمة وموقع وفرع وفترة — للخدمة؛ مواد النظافة والمستهلكات في54009. لا يكرر نفس التوريد بين الحسابين.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5401902",
    "name": "خدمات الحراسة",
    "parent": "54019",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند وجود خدمة حراسة — عقد وموقع وفرع وفترة — لعقد الخدمة؛ أجور حارس موظف بالمنشأة ضمن54002 دون تكرار.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5401903",
    "name": "خدمات مكافحة الآفات",
    "parent": "54019",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند تحمل خدمة مكافحة — عقد أو زيارة وموقع وفترة — مصروف خدمة تشغيلية؛ لا يكرر ضمن عقد نظافة شامل يتضمن الخدمة نفسها.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5401904",
    "name": "خدمات رفع المخلفات",
    "parent": "54019",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند تحمل رفع مخلفات — خدمة وموقع وفرع ومستند — خدمة التخلص التشغيلي؛ خسارة إتلاف المخزون في52001 منفصلة عن أجرة الرفع.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5401905",
    "name": "فحوص دورية للسلامة وأنظمة التشغيل",
    "parent": "54019",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند تحمل فحص دوري مستقل — فحص معتمد وموقع أو نظام وتاريخ — لخدمة الفحص فقط؛ الصيانة والإصلاح54005 والرسم الحكومي5400705. لا تكرر خدمة واحدة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54021",
    "name": "مصروف ضريبة استقطاع متحملة",
    "parent": "54",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند تحمل استقطاع خدمة مصروفة — خدمة وعقد وتحمل ضريبة؛ الالتزام21405 — لزيادة متحملة لم تدخل أصلًا ضمن مصروف الخدمة؛ التكلفة المؤهلة لأصل أو مخزون تتبعه. المحسوم من المورد ليس مصروفًا إضافيًا.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "54022",
    "name": "مصروفات تشغيلية أخرى",
    "parent": "54",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 31
    },
    "description": "عند حدوث مصروف تشغيلي محدد — مستند وسبب وفرع ومركز تكلفة عند الحاجة — للمصروف التشغيلي المعروف الذي لا يناسبه حساب محدد؛ يفصل الجوهري والمتكرر. لا أصول أو مخزون أو تمويل أو مسحوبات أو فروق مجهولة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "55",
    "name": "تكاليف التمويل",
    "parent": "5",
    "classification": "expense",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "55001",
    "name": "فوائد وأرباح وتكاليف تمويل",
    "parent": "55",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 35
    },
    "description": "عند وجود تمويل — جدول تمويل؛ فترة واستحقاق — تكلفة التمويل منفصلة عن أصل القرض؛ تعالج الرسوم المرتبطة بحسب السياسة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "55002",
    "name": "تكلفة تمويل التزامات الإيجار",
    "parent": "55",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 35
    },
    "description": "مع معالجة حق الاستخدام — جدول عقد إيجار — يفصل عن سداد أصل الالتزام وإهلاك حق الاستخدام.",
    "ref_function": null,
    "module": "rent"
  },
  {
    "code": "56",
    "name": "الزكاة وضريبة الدخل",
    "parent": "5",
    "classification": "expense",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "56001",
    "name": "مصروف الزكاة",
    "parent": "56",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 37
    },
    "description": "عند انطباق الزكاة — تسوية زكوية؛ يقابله 21403 — حسب الكيان وملفه؛ ليس ضريبة مدخلات أو قيمة مضافة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "56002",
    "name": "مصروف ضريبة دخل حالية",
    "parent": "56",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 36
    },
    "description": "عند انطباق ضريبة الدخل — تسوية ضريبة جارية؛ يقابله 21404 — الدفعات المقدمة 11503 تسوى دون تكرار المصروف.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "56003",
    "name": "مصروف أو دخل ضريبة دخل مؤجلة",
    "parent": "56",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 36
    },
    "description": "عند انطباق الإطار والضريبة — فروق مؤقتة؛ 12601 و22301 — قد يكون دائنًا؛ أثر البنود خارج النتيجة يتبع أصلها، ولا يرحل كله لهذا المصروف.",
    "ref_function": null,
    "module": "deferred_tax"
  },
  {
    "code": "57",
    "name": "مصروفات وخسائر أخرى محددة الطبيعة",
    "parent": "5",
    "classification": "expense",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع فقط؛ لا يقبل قيودًا مباشرة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "57001",
    "name": "خسائر فروق عملة",
    "parent": "57",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 34
    },
    "description": "عند دعم العملات الأجنبية — تسويات وترجمة نقدية؛ مصدر العملية والعملة — بند العرض حسب الإطار وطبيعة العملية؛ ليست تلقائيًا تمويلًا أو تكلفة شراء.",
    "ref_function": null,
    "module": "fx"
  },
  {
    "code": "57002",
    "name": "خسائر التخلص من أصول غير متداولة",
    "parent": "57",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 34
    },
    "description": "عند التخلص من أصل — صافي خسارة تصرف؛ سجل أصل — إلغاء التكلفة والمجمعات في دورة واحدة؛ لا يسجل المكسب والخسارة لنفس الأثر.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "57003",
    "name": "تكاليف استيراد وتأخير غير مؤهلة للتحميل",
    "parent": "57",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 34
    },
    "description": "عند وجود تكلفة غير مؤهلة — دفتر شحنة وسبب استبعاد التكلفة — يفصل المؤهل وغير المؤهل حسب السياسة والأدلة؛ لا تحمل كل فاتورة شحن للمخزون آليًا.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "57004",
    "name": "خسائر انخفاض أصول غير متداولة",
    "parent": "57",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 34
    },
    "description": "عند الاعتراف بانخفاض — تقييم أصل؛ 12209 أو12409 أو12509 — وفق المعالجة المعتمدة؛ لا تكرر الإهلاك أو الإطفاء أو تخالف معالجة عنصر حقوق.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "57005",
    "name": "مصروف مخصصات التزامات تعاقدية",
    "parent": "57",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 34
    },
    "description": "عند وجوب إثبات المقابل مصروفًا — التزام محدد؛ 21603 أو22203 بحسب الأجل — لا يستخدم إذا كان المقابل تكلفة أصل مؤهل أو تكلفة تمويل؛ يعالج وفق أصل الالتزام.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "57006",
    "name": "غرامات ومخالفات حكومية",
    "parent": "57",
    "classification": "expense",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — تجميع الغرامات المعترف بها على المنشأة؛ فصل الإثبات المحاسبي عن قابلية الحسم الضريبي. لا ترحيل على الأب.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5700601",
    "name": "مخالفات بلدية وتجارية",
    "parent": "57006",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 34
    },
    "description": "عند الاعتراف بمخالفة على المنشأة — جهة وقرار مخالفة وسبب وموقع — تفصل عن رسوم الرخص؛ المعالجة الضريبية موثقة بحسب نظام المنشأة، وليست حسمًا آليًا.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5700602",
    "name": "مخالفات العمل والإقامات",
    "parent": "57006",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 34
    },
    "description": "عند الاعتراف بمخالفة على المنشأة — جهة ومعاملة وعامل وسبب عند صلته — غرامة مستقلة عن رسم الإقامة أو العمل؛ يحدد من يتحملها مع حفظ المستند.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5700603",
    "name": "مخالفات مرورية تتحملها المنشأة",
    "parent": "57006",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 34
    },
    "description": "عند الاعتراف بتحمل المنشأة — مركبة ومخالفة ومسؤولية موثقة — إن نشأ حق قابل للتحصيل على طرف يتابع بحسب حقيقته؛ لا تعد كل مخالفة شخصية مصروف منشأة.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5700604",
    "name": "غرامات ضريبية وجمركية",
    "parent": "57006",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 34
    },
    "description": "عند الاعتراف بغرامة مستحقة — نوع ضريبة أو جمارك وقرار وفترة — تفصل عن أصل الضريبة والجمارك وتكلفة المخزون. قابلية الحسم الضريبي ليست نتيجة التسجيل الدفتري.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "57007",
    "name": "تعويضات وجزاءات تعاقدية معالجة كمصروف",
    "parent": "57",
    "classification": "expense",
    "is_group": true,
    "nature": null,
    "closing": null,
    "presentation": null,
    "description": "هيكلي — تجميع الحسابات التابعة — للمقابل الذي يعالج مصروفًا بحسب حقيقة العقد؛ تخفيض مقابل بيع إلى حساب الإيراد المقابل المناسب. الأب لا يقبل قيودًا.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5700701",
    "name": "جزاءات تأخير تنفيذ معالجة كمصروف",
    "parent": "57007",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 34
    },
    "description": "عند وجوب معالجة الجزاء مصروفًا — عقد وطرف وسبب ومستند استحقاق — تخفيض مقابل بيع يعالج في420xx أو43009 المناسب؛ التكلفة المؤهلة لأصل تتبعه. لا تصنيف آلي بالاسم.",
    "ref_function": null,
    "module": null
  },
  {
    "code": "5700702",
    "name": "تعويضات إخلال تعاقدي معالجة كمصروف",
    "parent": "57007",
    "classification": "expense",
    "is_group": false,
    "nature": "debit",
    "closing": "temporary",
    "presentation": {
      "type": "fixed",
      "line": 34
    },
    "description": "عند الاعتراف بتعويض مصروف — عقد وطرف وإخلال ومبلغ مؤيد — تتبع حقيقة العملية؛ تفصل عن الغرامات الحكومية وعن تخفيض الإيراد. يراجع الحسم الضريبي بشكل مستقل.",
    "ref_function": null,
    "module": null
  }
] as const;

export function approvedFabricTemplate() {
  return {
    slug: 'fabric-trading',
    version: '2.1.0',
    name: 'شجرة حسابات تجارة الأقمشة المعتمدة',
    activity: 'تجارة الأقمشة',
    currency: 'SAR',
    description: 'الدليل المعتمد لتجارة الأقمشة (236 حسابًا). مصروف الإيجار 54001 ضمن الأساس. أصول والتزامات حق الاستخدام والعملات الأجنبية ومنافع الموظفين والضريبة المؤجلة لا تُفعّل مع القالب؛ تُضاف لاحقًا من تأسيس الدليل.',
    profile_version: 'fabric-admin-profile@1.0.0',
    accounts: APPROVED_FABRIC_ACCOUNTS.map((a) => ({ ...a })),
  };
}
