Saved phpIPAM API answers for `networks.server.test.ts`, in the shape of
phpIPAM's REST API (`{ code, success, data }`; ids and numbers as strings;
custom fields as top-level `custom_*` keys). The tests serve them through a
fake fetch; nothing here calls phpIPAM.
