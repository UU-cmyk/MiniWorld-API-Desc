--- @class CloudSever
--- 云服数据存储接口 CloudSever
local CloudSever = {}
_G.CloudSever = CloudSever

--- 获取数据表中指定键的列表
--- @param libvarid string @数据表变量设计名
--- @param key string @键名
--- @param callback function @回调函数
--- @return table @数据列表
function CloudSever:GetDataListByKey(libvarid, key, callback) return {} end

--- 获取当前云服房间ID
--- @return string @房间ID
function CloudSever:GetRoomID() return "" end

--- 设置数据表中指定键的值
--- @param libvarid string @数据表变量设计名
--- @param key string @键名
--- @param value any @值
--- @return boolean @是否设置成功
function CloudSever:SetDataListBykey(libvarid, key, value) return true end

--- 设置数据表中指定键的值
--- @param libvarid string @数据表变量设计名
--- @param key string @键名
--- @param value any @值
--- @return boolean @是否设置成功
function CloudSever:SetDataListValue(libvarid, key, value) return true end
