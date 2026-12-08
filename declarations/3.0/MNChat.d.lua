--- @class Chat
--- 消息模块管理接口 - Chat
local Chat = {}
_G.Chat = Chat

--- 发送系统信息
--- 
--- **注意：playerId参数传0，表示发送给所有玩家**
--- @param content string @内容
--- @param playerId number @玩家ID
--- @return boolean @是否发送成功
function Chat:SendSystemMsg(content, playerId) return true end

--- 发送聊天消息(默认全部玩家)
--- @param content string @消息内容
--- @param playerID number @玩家ID(0表示所有玩家)
--- @return boolean @是否发送成功
function Chat:SendChat(content, playerID) return true end
