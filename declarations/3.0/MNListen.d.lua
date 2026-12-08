--- @class Listen
--- 监听参数管理接口 Listen
local Listen = {}
_G.Listen = Listen

--- 添加图文信息监听触发器参数
--- @param objid number @刷新的对象ID
--- @param funcs table @回调方法列表
--- @param param table @参数信息
--- @return boolean @是否添加成功
function Listen:AddGraphicsListenParam(objid, funcs, param) return true end
